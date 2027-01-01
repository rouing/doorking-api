// Pure in-memory unit tests for Stage 2 API core data-loss & contract fixes (no PostgreSQL).
import assert from 'node:assert/strict';
import test from 'node:test';
import * as dk from '../index.ts';
import {
  CALL_FORWARD_BEGIN_OFFSET,
  CALL_FORWARD_DAYS_OFFSET,
  CALL_FORWARD_OFFSET,
  DATA1812_FILE,
  DATA1812_SIZE,
  DND_DAYS_OFFSET,
  DND_OFFSET,
  TIME_ZONES_OFFSET,
} from '../src/board-1812.ts';
import { series1812Adapter } from '../src/families/series1812.ts';
import { series30Adapter } from '../src/families/series30.ts';
import { series4eAdapter } from '../src/families/series4e.ts';
import { applySettings1812, decodeSettings1812 } from '../src/settings-1812.ts';
import { must } from './helpers/assert.ts';

function synthGate(): dk.BoardBuffers {
  const names = Buffer.alloc(64000, 0xff);
  for (const field of dk.GATE_SETTING_FIELDS) {
    if (/^sec\d+tz\d(Relays|Floors)$/.test(field.key)) {
      names.fill(0, field.offset, field.offset + field.type.size);
    }
  }
  for (const [from, to] of [
    [0x100, 0x114],
    [0x144, 0x145],
    [0x179, 0x18d],
  ] as const) {
    names.fill(0x20, from, to);
  }
  names.set([1, 2, 3, 4], 0);
  names[0x40] = 3;
  names.set([0x99, 0x99], 0xb2);
  names.write('Lee, K'.padEnd(15, ' '), 0xf80, 15, 'latin1');
  names[0xf80 + 15] = 0x20;
  names.write(' 101', 0xf80 + 16, 4, 'latin1');
  names.write('Acme Co'.padEnd(15, ' '), 0xf94, 15, 'latin1');
  names[0xf94 + 15] = 0x01;
  names.write(' 900', 0xf94 + 16, 4, 'latin1');
  const phone = Buffer.alloc(30080, 0xff);
  // 101: phone 554962, entryCode 1234, MemPLUS unset access 0xFF, floor unset 0xFF
  Buffer.from([0xf1, 0x01, 0xff, 0x08, 0x77, 0xd2, 0x12, 0x34, 0xff, 0xff]).copy(phone, 0);
  const cards = Buffer.alloc(32000, 0xff);
  return { names, phone, cards, areaCodeMode: 255 };
}

const toFiles = (b: dk.BoardBuffers) => ({
  'names.bin': b.names,
  'phone.bin': b.phone,
  'cards.bin': b.cards,
});

const fieldOffset = (key: string) => {
  const f = must(dk.GATE_SETTING_FIELDS.find((s) => s.key === key));
  return { offset: f.offset, size: f.type.size };
};

test('H-2: partial update omitting hidden preserves hidden bit when entry already had name+phone', () => {
  const start = synthGate();
  const hidden = series30Adapter.directory.updateResident(
    toFiles(start),
    start.areaCodeMode,
    '101',
    { hidden: true },
    {},
  );
  const afterEntryCode = series30Adapter.directory.updateResident(
    hidden.files,
    hidden.mode,
    '101',
    { entryCode: '4821' },
    {},
  );
  const row = must(
    dk
      .residentRows(dk.toBoardBuffers(afterEntryCode.files, afterEntryCode.mode))
      .rows.find((r) => r.directoryCode === '101'),
  );
  assert.equal(row.hidden, true);
  assert.equal(row.entryCode, '4821');

  // Adding a phone number to a hidden resident keeps them hidden until hidden: false is explicit.
  const noPhone = series30Adapter.directory.updateResident(
    hidden.files,
    hidden.mode,
    '101',
    { phone: '' },
    {},
  );
  const rePhone = series30Adapter.directory.updateResident(
    noPhone.files,
    noPhone.mode,
    '101',
    { phone: '5559999' },
    {},
  );
  const stillHiddenRow = must(
    dk
      .residentRows(dk.toBoardBuffers(rePhone.files, rePhone.mode))
      .rows.find((r) => r.directoryCode === '101'),
  );
  assert.equal(stillHiddenRow.hidden, true);

  const explicitShow = series30Adapter.directory.updateResident(
    rePhone.files,
    rePhone.mode,
    '101',
    { hidden: false },
    {},
  );
  const shownRow = must(
    dk
      .residentRows(dk.toBoardBuffers(explicitShow.files, explicitShow.mode))
      .rows.find((r) => r.directoryCode === '101'),
  );
  assert.equal(shownRow.hidden, false);

  // Importing a row with hidden: true and a phone keeps the existing resident hidden.
  const importedHidden = series30Adapter.directory.importResidents(
    rePhone.files,
    rePhone.mode,
    [{ directoryCode: '101', hidden: true, phone: '5558888' }],
    { editOpts: {} },
  );
  assert.deepEqual(importedHidden.errors, []);
  const importedRow = must(
    dk
      .residentRows(dk.toBoardBuffers(importedHidden.files, importedHidden.mode))
      .rows.find((r) => r.directoryCode === '101'),
  );
  assert.equal(importedRow.hidden, true);
});

test('W-13 & W-19: CSV importResidents keeps hidden, preserves omitted vendor, and skips equal decoded fields', () => {
  const start = synthGate();
  const hidden = series30Adapter.directory.updateResident(
    toFiles(start),
    start.areaCodeMode,
    '101',
    { hidden: true },
    {},
  );
  // Unchanged re-import of MemPLUS 0xFF access byte exported as 0,0 + omitted hidden/vendor preserves 0xFF, hidden=true, vendor=true.
  const imported = series30Adapter.directory.importResidents(
    hidden.files,
    hidden.mode,
    [
      {
        directoryCode: '101',
        name: 'Lee, K',
        phone: '554962',
        entryCode: '1234',
        securityLevel: 0,
        elevatorRef: 0,
      },
      { directoryCode: '900', name: 'Acme Co' },
    ],
    { editOpts: { zeroAccessIsUnset: false } },
  );
  assert.deepEqual(imported.errors, []);
  const bufs = dk.toBoardBuffers(imported.files, imported.mode);
  const res = must(dk.residentRows(bufs).rows.find((r) => r.directoryCode === '101'));
  const ven = must(dk.residentRows(bufs).rows.find((r) => r.directoryCode === '900'));
  assert.equal(res.hidden, true);
  assert.equal(bufs.phone[must(dk.findPhoneRecord(bufs.phone, '101')) + 8], 0xff);
  assert.equal(ven.type, 'Vendor');

  // Explicit hidden: true on a new row is respected.
  const withNew = series30Adapter.directory.importResidents(
    imported.files,
    imported.mode,
    [{ directoryCode: '105', name: 'New, P', phone: '5551111', hidden: true }],
    { editOpts: {} },
  );
  const added = must(
    dk
      .residentRows(dk.toBoardBuffers(withNew.files, withNew.mode))
      .rows.find((r) => r.directoryCode === '105'),
  );
  assert.equal(added.hidden, true);
});

test('H-1: all 10 off-canon/dormant byte cases pass checkRoundTrip and survive buildFiles verbatim', () => {
  const base = synthGate();
  const patches: [string, number[]][] = [
    ['holdOpen3Begin', [0x00, 0x00]],
    ['displayLine1', Array.from({ length: fieldOffset('displayLine1').size }, () => 0xff)],
    ['facilityCode2', [0x01, 0x2c]],
    ['apbMode', [0x00]],
    ['apbScheduleTime', [0x00, 0x00]],
    ['holiday7', [0x00, 0x00]],
    ['sec5tz2Relays', [0xff, 0xff, 0xff]],
  ];
  for (const [key, bytes] of patches) {
    const { offset } = fieldOffset(key);
    base.names.set(bytes, offset);
  }
  // Resident 101: floor = 0x00 (out of 1..64), access = 0x1F (level 31), orphan areaCodeIndex = 7.
  base.phone[2] = 7;
  base.phone[8] = 0x1f;
  base.phone[9] = 0x00;

  const rt = dk.checkRoundTrip(base);
  assert.equal(rt.ok, true, JSON.stringify(rt));

  const working = dk.decodeWorking(base);
  const built = dk.buildFiles(base, working, { masterCode: '1234' });
  assert.ok(built.names.equals(base.names));
  assert.ok(built.phone.equals(base.phone));

  // Floor = 0x41 (65, out of 1..64) also round-trips verbatim.
  const floor65 = { ...base, phone: Buffer.from(base.phone) };
  floor65.phone[9] = 0x41;
  assert.equal(dk.checkRoundTrip(floor65).ok, true);
  assert.equal(
    dk.buildFiles(floor65, dk.decodeWorking(floor65), { masterCode: '1234' }).phone[9],
    0x41,
  );

  // Echoing raw setting value keeps bytes verbatim; inventing a new raw token is refused.
  const decoded = dk.decodeGateSettings(base.names);
  const fac2 = must(decoded.find((s) => s.key === 'facilityCode2'));
  assert.equal(fac2.value, '? (012c)');
  const echoed = dk.applyGateSettings(base.names, { facilityCode2: fac2.value });
  assert.equal(echoed.changed.length, 0);
  assert.throws(
    () => dk.applyGateSettings(base.names, { facilityCode2: '? (012d)' }),
    /raw byte value can only be kept as stored/,
  );
});

test('B-1/M-4 + L-4: 0xFF-parent 1812 image round-trips verbatim; parent toggle leaves children untouched; echoing invalid value skips fw validation', () => {
  const blank = Buffer.alloc(DATA1812_SIZE, 0xff);
  const rt = series1812Adapter.directory.checkRoundTrip({ [DATA1812_FILE]: blank }, null);
  assert.equal(rt.ok, true, JSON.stringify(rt));

  // Out-of-domain callForwardMode=0x03, dndEnabled=0x02, and half-set time stay verbatim.
  const odd = Buffer.from(blank);
  odd[CALL_FORWARD_OFFSET] = 0x03;
  odd[DND_OFFSET] = 0x02;
  odd[CALL_FORWARD_BEGIN_OFFSET] = 0x00;
  odd[CALL_FORWARD_BEGIN_OFFSET + 1] = 0x08;
  const oddSettings = decodeSettings1812({ [DATA1812_FILE]: odd });
  assert.equal(must(oddSettings.find((s) => s.key === 'callForwardMode')).value, '? (0x3)');
  assert.equal(must(oddSettings.find((s) => s.key === 'dndEnabled')).value, '? (0x2)');
  assert.equal(must(oddSettings.find((s) => s.key === 'callForwardTime')).value, '? (0008ffff)');

  // 0xFF on days/holiday/relays decodes via bitmask decoders and stays 0xFF across parent toggle.
  const settingVal = (buf: Buffer, key: string) =>
    must(decodeSettings1812({ [DATA1812_FILE]: buf }).find((s) => s.key === key)).value;
  for (const key of ['timeZone1Active', 'callForwardMode', 'dndEnabled']) {
    assert.equal(settingVal(blank, key), '? (0xff)', `${key} before toggle`);
  }
  for (const key of ['timeZone1Days', 'callForwardDays', 'dndDays']) {
    assert.equal(settingVal(blank, key), 'SMTWTFS', `${key} before toggle`);
  }
  for (const key of ['timeZone1Holiday', 'callForwardHoliday', 'dndHoliday']) {
    assert.equal(settingVal(blank, key), 'Yes', `${key} before toggle`);
  }
  assert.equal(settingVal(blank, 'timeZone1Relays'), '0,1,2,3,4,5,6,7');

  const toggled = must(
    applySettings1812({ [DATA1812_FILE]: blank }, { timeZone1Active: 'No' }).files[DATA1812_FILE],
  );
  assert.equal(toggled[TIME_ZONES_OFFSET], 0x00);
  assert.equal(toggled[TIME_ZONES_OFFSET + 5], 0xff);
  assert.equal(toggled[TIME_ZONES_OFFSET + 6], 0xff);
  assert.equal(toggled[CALL_FORWARD_DAYS_OFFSET], 0xff);
  assert.equal(toggled[DND_DAYS_OFFSET], 0xff);
  for (const key of ['timeZone1Days', 'callForwardDays', 'dndDays']) {
    assert.equal(settingVal(toggled, key), 'SMTWTFS', `${key} after toggle`);
  }
  for (const key of ['timeZone1Holiday', 'callForwardHoliday', 'dndHoliday']) {
    assert.equal(settingVal(toggled, key), 'Yes', `${key} after toggle`);
  }
  assert.equal(settingVal(toggled, 'timeZone1Relays'), '0,1,2,3,4,5,6,7');

  // Clearing only Holiday on 0xFF preserves all day bits (0xFE, not 0x00).
  const holidayOff = must(
    applySettings1812({ [DATA1812_FILE]: blank }, { timeZone1Holiday: 'No' }).files[DATA1812_FILE],
  );
  assert.equal(holidayOff[TIME_ZONES_OFFSET + 5], 0xfe);

  // L-4: echoing decoded out-of-rule value skips firmware gate validation.
  const fwBuf = Buffer.from(blank);
  const fwInfo = { boardId: 1812, fwRev: 5, fwDate: '', compatSuffix: '', raw: '' };
  const smtpBefore = must(
    decodeSettings1812({ [DATA1812_FILE]: fwBuf }, fwInfo).find((s) => s.key === 'emailSmtpPort'),
  ).value;
  const echoed = applySettings1812(
    { [DATA1812_FILE]: fwBuf },
    { emailSmtpPort: smtpBefore },
    fwInfo,
  );
  assert.equal(echoed.changed.length, 0);
  assert.throws(
    () => applySettings1812({ [DATA1812_FILE]: fwBuf }, { emailSmtpPort: '587' }, fwInfo),
    /SMTP port must be 25/,
  );
});

test('M-1: renaming preserves unused area-code slots; area-code mode change appears in changeDetails with a rename', () => {
  const start = synthGate();
  const withAc = dk.applyResidentEdit(start, { directoryCode: '101', areaCode: '214' });
  const movedAc = dk.applyResidentEdit(withAc, { directoryCode: '101', areaCode: '972' });
  const renamed = series30Adapter.directory.updateResident(
    toFiles(movedAc),
    movedAc.areaCodeMode,
    '101',
    { name: 'Lee, Kay' },
    {},
  );
  const afterBufs = dk.toBoardBuffers(renamed.files, renamed.mode);
  assert.deepEqual(
    dk.parseNamesBin(afterBufs.names, afterBufs.areaCodeMode).areaCodes.slice(0, 2),
    ['214', '972'],
  );

  // Changing area-code mode + renaming in one diff emits both resident and layout rows.
  const mode10 = dk.convertAreaCodeMode(afterBufs, 10);
  const renamedIn10 = dk.applyResidentEdit(mode10, { directoryCode: '101', name: 'Lee, Q' });
  const details = series30Adapter.directory.changeDetails(
    toFiles(afterBufs),
    afterBufs.areaCodeMode,
    toFiles(renamedIn10),
    renamedIn10.areaCodeMode,
  );
  const layoutRow = must(details.find((d) => d.key === 'layout'));
  assert.ok(
    layoutRow.fields.some(
      (f) => f.fieldKey === 'areaCodeMode' && f.from === '255' && f.to === '10',
    ),
  );
  assert.ok(details.some((d) => d.key === '101'));
});

test('B-7: unpackFullHttpBin rejects non-0xFF bytes in the gap', () => {
  const img = dk.packFullHttpBin(toFiles(synthGate()));
  assert.doesNotThrow(() => dk.unpackFullHttpBin(img));
  img[dk.FULLHTTP_NAMES_LEN + 4] = 0x42;
  assert.throws(() => dk.unpackFullHttpBin(img), /non-0xFF data/);
});

test('A-1: exact stored values replace rawPhone (handoff, revert, swapped table, new area code, 255->10, rawEntryCode, floor 65)', () => {
  const areaOff = dk.namesLayout(synthGate().names, 255).areaCodeOffset;

  // 1. Entry-code handoff with unusual stored resident (floor 0x00, level 31) does not 409.
  const handoffBase = synthGate();
  handoffBase.phone[8] = 0x1f;
  handoffBase.phone[9] = 0x00;
  handoffBase.names.write('Kim, J'.padEnd(15, ' '), 0xfa8, 15, 'latin1');
  handoffBase.names[0xfa8 + 15] = 0x20;
  handoffBase.names.write(' 102', 0xfa8 + 16, 4, 'latin1');
  Buffer.from([0xf1, 0x02, 0xff, 0x08, 0x77, 0xd3, 0xff, 0xff, 0xff, 0xff]).copy(
    handoffBase.phone,
    10,
  );
  const handoffState = dk.decodeWorking(handoffBase);
  must(handoffState.residents.find((r) => r.directoryCode === '101')).entryCode = '9999';
  must(handoffState.residents.find((r) => r.directoryCode === '102')).entryCode = '1234';
  const handoffBuilt = dk.buildFiles(handoffBase, handoffState, { masterCode: '1234' });
  assert.equal(handoffBuilt.phone[9], 0x00);
  assert.equal(handoffBuilt.phone[8], 0x1f);
  assert.equal(dk.bcd(handoffBuilt.phone.subarray(6, 8)), '9999');
  assert.equal(dk.bcd(handoffBuilt.phone.subarray(16, 18)), '1234');

  // 2. Reverting area code gives 214, not 469, even when floor is 0x00.
  const revertBase = synthGate();
  Buffer.from('f214f469', 'hex').copy(revertBase.names, areaOff);
  revertBase.phone[2] = 0; // 214
  revertBase.phone[9] = 0x00;
  const working214 = dk.decodeWorking(revertBase);
  const movedBase = { ...revertBase, phone: Buffer.from(revertBase.phone) };
  movedBase.phone[2] = 1; // 469
  const reverted = dk.buildFiles(movedBase, working214, { masterCode: '1234' });
  const revertedRow = must(dk.residentRows(reverted).rows.find((r) => r.directoryCode === '101'));
  assert.equal(revertedRow.areaCode, '214');
  assert.equal(reverted.phone[9], 0x00);

  // 3. Rebasing onto a swapped area-code table resolves 214, not 972.
  const swappedBase = synthGate();
  Buffer.from('f972f214', 'hex').copy(swappedBase.names, areaOff);
  swappedBase.phone[2] = 1; // 214
  swappedBase.phone[9] = 0x00;
  const swappedWorking = dk.decodeWorking(revertBase);
  swappedWorking.areaCodes = dk.parseNamesBin(swappedBase.names, 255).areaCodes;
  const rebasedSwapped = dk.buildFiles(swappedBase, swappedWorking, { masterCode: '1234' });
  const swappedRow = must(
    dk.residentRows(rebasedSwapped).rows.find((r) => r.directoryCode === '101'),
  );
  assert.equal(swappedRow.areaCode, '214');
  assert.equal(rebasedSwapped.phone[2], 1);

  // 4. New area code on an unusual stored resident is preserved on rebase.
  const withNewAc = dk.decodeWorking(revertBase);
  withNewAc.areaCodes[2] = '512';
  must(withNewAc.residents.find((r) => r.directoryCode === '101')).areaCode = '512';
  const rebasedNewAc = dk.buildFiles(revertBase, withNewAc, { masterCode: '1234' });
  const newAcRow = must(dk.residentRows(rebasedNewAc).rows.find((r) => r.directoryCode === '101'));
  assert.equal(newAcRow.areaCode, '512');

  // 5. 255 -> 10 mode transition encodes 0x0877d2 (554962) as BCD 055-4962, not raw 008-77d2.
  const mode255 = synthGate();
  mode255.phone[9] = 0x00;
  const state10 = dk.decodeWorking(mode255);
  state10.areaCodeMode = 10;
  state10.areaCodes = Array.from({ length: 10 }, () => null);
  const built10 = dk.buildFiles(mode255, state10, { masterCode: '1234' });
  const row10 = must(dk.residentRows(built10).rows.find((r) => r.directoryCode === '101'));
  assert.equal(row10.phone, '055-4962');
  assert.equal(built10.phone[9], 0x00);

  // 6. Non-decimal entry-code bytes round-trip via rawEntryCode and ignore injected ResidentEdit fields.
  const oddEntry = synthGate();
  oddEntry.phone[6] = 0x12;
  oddEntry.phone[7] = 0x3a;
  assert.equal(dk.checkRoundTrip(oddEntry).ok, true);
  const oddWorking = dk.decodeWorking(oddEntry);
  assert.equal(oddWorking.residents[0]?.rawEntryCode, '123a');
  const oddBuilt = dk.buildFiles(oddEntry, oddWorking, { masterCode: '1234' });
  assert.equal(oddBuilt.phone.subarray(6, 8).toString('hex'), '123a');

  const userInject = dk.applyResidentEdit(synthGate(), {
    directoryCode: '101',
    name: 'Lee, K',
    rawAreaIndex: 7,
    rawEntryCode: '123a',
  } as dk.ResidentEdit);
  assert.equal(userInject.phone[2], 0xff);
  assert.equal(userInject.phone.subarray(6, 8).toString('hex'), '1234');

  // 7. User-submitted floor 65 is still refused with HTTP 400.
  assert.throws(
    () => dk.applyResidentEdit(synthGate(), { directoryCode: '101', floor: 65 }),
    (err: { status?: number; message?: string }) =>
      err.status === 400 && /Floor must be 1-64 or blank/.test(err.message ?? ''),
  );
});

test('A-7: apbMode decodes 0x00 as raw token, 0xFF as Off, and 1..3 as active modes', () => {
  const apb = must(dk.GATE_SETTING_FIELDS.find((f) => f.key === 'apbMode'));
  const expected: [number, string][] = [
    [0x00, '? (0x0)'],
    [0xff, 'Off'],
    [0x01, 'Passive'],
    [0x02, 'Active'],
    [0x03, 'Trap'],
  ];
  for (const [byte, value] of expected) {
    const gate = synthGate();
    gate.names[apb.offset] = byte;
    const setting = must(dk.decodeGateSettings(gate.names).find((s) => s.key === 'apbMode'));
    assert.equal(setting.value, value);
  }
});

test('A-9: bad card items throw 400 without clearing existing cards', () => {
  const base = dk.applyResidentEdit(synthGate(), { directoryCode: '101', cards: ['12345'] });
  for (const cards of [[{ bad: true }], ['12345', { bad: true }], [null], [true]]) {
    assert.throws(
      () => dk.applyResidentEdit(base, { directoryCode: '101', cards }),
      (err: { status?: number; message?: string }) =>
        err.status === 400 && /Card number must be text/.test(err.message ?? ''),
    );
    assert.throws(
      () =>
        series30Adapter.directory.updateResident(
          toFiles(base),
          base.areaCodeMode,
          '101',
          { cards },
          {},
        ),
      (err: { status?: number; message?: string }) =>
        err.status === 400 && /Card number must be text/.test(err.message ?? ''),
    );
  }
  const row = must(dk.residentRows(base).rows.find((r) => r.directoryCode === '101'));
  assert.deepEqual(row.cards, ['12345']);

  // importResidents treats malformed card array entries as an error row rather than clearing cards.
  for (const cards of [[{ bad: true }], [null], [true]]) {
    const imported = series30Adapter.directory.importResidents(
      toFiles(base),
      base.areaCodeMode,
      [{ directoryCode: '101', cards }],
      { editOpts: {} },
    );
    assert.equal(imported.errors.length, 1);
    const afterImport = dk.toBoardBuffers(imported.files, imported.mode);
    const afterRow = must(dk.residentRows(afterImport).rows.find((r) => r.directoryCode === '101'));
    assert.deepEqual(afterRow.cards, ['12345']);
  }

  // 1812 rejects [null] as the first card with HTTP 400 and leaves existing card intact.
  const img1812 = Buffer.alloc(DATA1812_SIZE, 0xff);
  const seeded1812 = series1812Adapter.directory.createResident(
    { [DATA1812_FILE]: img1812 },
    null,
    { directoryCode: '01', name: 'Lee, K', cards: ['12345'] },
    {},
  );
  assert.throws(
    () =>
      series1812Adapter.directory.updateResident(
        seeded1812.files,
        null,
        '01',
        { cards: [null] },
        {},
      ),
    (err: { status?: number; message?: string }) =>
      err.status === 400 && /Card number must be text/.test(err.message ?? ''),
  );
  const row1812 = must(
    series1812Adapter.directory
      .parseDirectory(seeded1812.files, null)
      .rows.find((r) => r.directoryCode === '01'),
  );
  assert.deepEqual(row1812.cards, ['12345']);
});

test('R3-1: MemPLUS unset 0xFF access byte honors explicit solo securityLevel: 0 vs echo vs elevator change', () => {
  const start = synthGate();
  const cases: Array<{ fields: Record<string, unknown>; expectedByte: number }> = [
    { fields: { securityLevel: 0 }, expectedByte: 0x00 },
    { fields: { securityLevel: 0, elevatorRef: 0 }, expectedByte: 0xff },
    { fields: { securityLevel: 0, elevatorRef: 4 }, expectedByte: 0x60 },
  ];
  for (const { fields, expectedByte } of cases) {
    const updated = series30Adapter.directory.updateResident(
      toFiles(start),
      start.areaCodeMode,
      '101',
      fields,
      { zeroAccessIsUnset: false },
    );
    const uBufs = dk.toBoardBuffers(updated.files, updated.mode);
    assert.equal(
      uBufs.phone[must(dk.findPhoneRecord(uBufs.phone, '101')) + 8],
      expectedByte,
      `updateResident ${JSON.stringify(fields)}`,
    );

    const imported = series30Adapter.directory.importResidents(
      toFiles(start),
      start.areaCodeMode,
      [{ directoryCode: '101', ...fields }],
      { editOpts: { zeroAccessIsUnset: false } },
    );
    assert.deepEqual(imported.errors, []);
    const iBufs = dk.toBoardBuffers(imported.files, imported.mode);
    assert.equal(
      iBufs.phone[must(dk.findPhoneRecord(iBufs.phone, '101')) + 8],
      expectedByte,
      `importResidents ${JSON.stringify(fields)}`,
    );
  }
});

test('R3-2: buildFiles reserves orphan area-code slots regardless of resident order or base orphan index', () => {
  for (const baseHasOrphanIndex of [true, false]) {
    for (const orphanFirst of [true, false]) {
      const base = synthGate();
      // Add resident 102 in base.
      base.names.write('Kim, J'.padEnd(15, ' '), 0xfa8, 15, 'latin1');
      base.names[0xfa8 + 15] = 0x20;
      base.names.write(' 102', 0xfa8 + 16, 4, 'latin1');
      Buffer.from([0xf1, 0x02, 0xff, 0x08, 0x77, 0xd3, 0xff, 0xff, 0xff, 0xff]).copy(
        base.phone,
        10,
      );
      if (baseHasOrphanIndex) {
        base.phone[must(dk.findPhoneRecord(base.phone, '101')) + 2] = 0;
      }
      const working = dk.decodeWorking(base);
      const r101 = must(working.residents.find((r) => r.directoryCode === '101'));
      const r102 = must(working.residents.find((r) => r.directoryCode === '102'));
      r101.name = 'Lee, Renamed';
      r101.areaCode = '';
      r101.rawAreaIndex = 0;
      r102.areaCode = '512';
      working.residents = orphanFirst
        ? [r101, r102, ...working.residents.filter((r) => r.directoryCode === '900')]
        : [r102, r101, ...working.residents.filter((r) => r.directoryCode === '900')];

      const built = dk.buildFiles(base, working, { masterCode: '1234' });
      const label = `baseOrphan=${baseHasOrphanIndex},orphanFirst=${orphanFirst}`;
      assert.deepEqual(
        dk.parseNamesBin(built.names, built.areaCodeMode).areaCodes,
        [null, '512'],
        label,
      );
      const built101 = must(dk.residentRows(built).rows.find((r) => r.directoryCode === '101'));
      assert.equal(built101.areaCode, '', label);
      assert.equal(built.phone[must(dk.findPhoneRecord(built.phone, '101')) + 2], 0, label);
    }
  }
});

test('R3-3: non-decimal hex phone matches only verbatim echo and allows clear or digit-subset replacement', () => {
  const base10 = dk.convertAreaCodeMode(synthGate(), 10);
  const off101 = must(dk.findPhoneRecord(base10.phone, '101'));
  Buffer.from([0xf5, 0x55, 0xa2, 0x35]).copy(base10.phone, off101 + 2);
  assert.equal(
    must(dk.residentRows(base10).rows.find((r) => r.directoryCode === '101')).phone,
    '555-a235',
  );

  for (const [incoming, expected] of [
    ['555-a235', '555-a235'],
    ['555235', '055-5235'],
    ['', ''],
  ] as const) {
    const updated = series30Adapter.directory.updateResident(
      toFiles(base10),
      base10.areaCodeMode,
      '101',
      { phone: incoming },
      {},
    );
    const uBufs = dk.toBoardBuffers(updated.files, updated.mode);
    assert.equal(
      must(dk.residentRows(uBufs).rows.find((r) => r.directoryCode === '101')).phone,
      expected,
      `updateResident ${incoming}`,
    );

    const imported = series30Adapter.directory.importResidents(
      toFiles(base10),
      base10.areaCodeMode,
      [{ directoryCode: '101', phone: incoming }],
      { editOpts: {} },
    );
    assert.deepEqual(imported.errors, []);
    const iBufs = dk.toBoardBuffers(imported.files, imported.mode);
    assert.equal(
      must(dk.residentRows(iBufs).rows.find((r) => r.directoryCode === '101')).phone,
      expected,
      `importResidents ${incoming}`,
    );
  }
});

test('A-10: keepUnusedMasks exempts only FF vs 00 and wrong nonzero mask still fails checkRoundTrip', () => {
  const maskField = must(dk.GATE_SETTING_FIELDS.find((f) => f.key === 'sec5tz2Relays'));
  const ffBase = synthGate();
  ffBase.names.fill(0xff, maskField.offset, maskField.offset + maskField.type.size);
  assert.equal(dk.checkRoundTrip(ffBase).ok, true);

  const wrongBuf = Buffer.alloc(maskField.type.size, 0x00);
  wrongBuf[0] = 0x01; // nonzero mask bit
  const target = Buffer.from(ffBase.names);
  wrongBuf.copy(target, maskField.offset);
  dk.keepUnusedMasks(target, ffBase.names);
  assert.equal(target[maskField.offset], 0x01);

  // Non-FF mask bytes are never rewritten by keepUnusedMasks.
  const floorMask = must(dk.GATE_SETTING_FIELDS.find((f) => f.key === 'sec5tz2Floors'));
  const nonZeroBase = synthGate();
  nonZeroBase.names.fill(0x00, floorMask.offset, floorMask.offset + floorMask.type.size);
  nonZeroBase.names[floorMask.offset] = 0x80; // floor 64 set, not unused
  const out = Buffer.from(nonZeroBase.names);
  out.fill(0x00, floorMask.offset, floorMask.offset + floorMask.type.size);
  dk.keepUnusedMasks(out, nonZeroBase.names);
  assert.equal(out[floorMask.offset], 0x00);
  // FF base is restored only when decoded target is unused (all-00), never for nonzero target bytes.
  const zeroTarget = Buffer.from(ffBase.names);
  zeroTarget.fill(0x00, maskField.offset, maskField.offset + maskField.type.size);
  dk.keepUnusedMasks(zeroTarget, ffBase.names);
  assert.deepEqual(
    zeroTarget.subarray(maskField.offset, maskField.offset + maskField.type.size),
    Buffer.alloc(maskField.type.size, 0xff),
  );
  // A wrong nonzero mask byte in base is never exempted by keepUnusedMasks.
  const badMask = Buffer.from(ffBase.names);
  badMask.fill(0x00, maskField.offset, maskField.offset + maskField.type.size);
  badMask[maskField.offset] = 0x80;
  const zeroOut = Buffer.from(badMask);
  zeroOut.fill(0x00, maskField.offset, maskField.offset + maskField.type.size);
  dk.keepUnusedMasks(zeroOut, badMask);
  assert.deepEqual(
    zeroOut.subarray(maskField.offset, maskField.offset + maskField.type.size),
    Buffer.alloc(maskField.type.size, 0x00),
  );
});

test('R4-1: buildFiles 10->255 allows replacing, clearing, or deleting non-decimal phone and rejects untouched with 409 PHONE_INVALID', () => {
  const base10 = dk.convertAreaCodeMode(synthGate(), 10);
  const off101 = must(dk.findPhoneRecord(base10.phone, '101'));
  Buffer.from([0xf5, 0x55, 0xa2, 0x35]).copy(base10.phone, off101 + 2);
  const working10 = dk.decodeWorking(base10);
  type TestResident = dk.WorkingState['residents'][number];
  const withResident = (
    update: (resident: TestResident) => TestResident | null,
  ): dk.WorkingState => ({
    ...working10,
    areaCodeMode: 255,
    residents: working10.residents.flatMap((resident) => {
      if (resident.directoryCode !== '101') return [resident];
      const next = update(resident);
      return next ? [next] : [];
    }),
  });

  // (a) Replacing with a decimal phone succeeds.
  const replaced = dk.buildFiles(
    base10,
    withResident((resident) => ({ ...resident, phone: '5550235' })),
  );
  assert.equal(replaced.areaCodeMode, 255);
  assert.equal(
    must(dk.residentRows(replaced).rows.find((r) => r.directoryCode === '101')).phone,
    '555-0235',
  );

  // (b) Clearing the phone succeeds.
  const cleared = dk.buildFiles(
    base10,
    withResident((resident) => ({ ...resident, phone: '' })),
  );
  assert.equal(cleared.areaCodeMode, 255);
  assert.equal(
    must(dk.residentRows(cleared).rows.find((r) => r.directoryCode === '101')).phone,
    '',
  );

  // (c) Deleting the resident succeeds.
  const deleted = dk.buildFiles(
    base10,
    withResident(() => null),
  );
  assert.equal(deleted.areaCodeMode, 255);
  assert.equal(
    dk.residentRows(deleted).rows.find((r) => r.directoryCode === '101'),
    undefined,
  );

  // (d) Keeping the non-decimal phone untouched fails with 409 PHONE_INVALID.
  assert.throws(
    () =>
      dk.buildFiles(
        base10,
        withResident((resident) => resident),
      ),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      const httpErr = err as Error & { status?: number; code?: string };
      assert.equal(httpErr.status, 409);
      assert.equal(httpErr.code, 'PHONE_INVALID');
      return true;
    },
  );
});

test('R4-2: rebasePlan and describeConflict describe raw metadata conflicts without leaking hex bytes', () => {
  const base = dk.decodeWorking(synthGate());
  type TestResident = dk.WorkingState['residents'][number];
  const withMeta = (patch: Partial<TestResident>): dk.WorkingState => ({
    ...base,
    residents: base.residents.map((resident) => {
      if (resident.directoryCode !== '101') return resident;
      const next: TestResident = { ...resident, ...patch };
      if (patch.rawAreaIndex === undefined && 'rawAreaIndex' in patch) delete next.rawAreaIndex;
      if (patch.rawEntryCode === undefined && 'rawEntryCode' in patch) delete next.rawEntryCode;
      if (patch.rawDevicePhone === undefined && 'rawDevicePhone' in patch)
        delete next.rawDevicePhone;
      return next;
    }),
  });
  const residentOf = (state: dk.WorkingState) =>
    must(state.residents.find((r) => r.directoryCode === '101'));

  const areaBase = withMeta({ rawAreaIndex: undefined });
  const areaMine = withMeta({ rawAreaIndex: 2 });
  const areaGate = withMeta({ rawAreaIndex: 5 });
  assert.ok(dk.rebasePlan(areaBase, areaMine, areaGate, 'series30').conflicts.length === 1);
  assert.deepEqual(dk.describeConflict('resident', residentOf(areaGate), residentOf(areaMine)), {
    gate: 'area code slot #5',
    mine: 'area code slot #2',
  });

  const entryBase = withMeta({ rawEntryCode: '0123' });
  const entryMine = withMeta({ rawEntryCode: undefined });
  const entryGate = withMeta({ rawEntryCode: 'f123' });
  assert.ok(dk.rebasePlan(entryBase, entryMine, entryGate, 'series30').conflicts.length === 1);
  const entryDesc = dk.describeConflict('resident', residentOf(entryGate), residentOf(entryMine));
  assert.deepEqual(entryDesc, { gate: 'stored entry code bytes', mine: 'standard' });
  assert.ok(!entryDesc.gate.includes('f123') && !entryDesc.mine.includes('f123'));

  const phoneBase = withMeta({ rawDevicePhone: 'a1b2c3d4' });
  const phoneMine = withMeta({ rawDevicePhone: undefined });
  const phoneGate = withMeta({ rawDevicePhone: '55aa77bb' });
  assert.ok(dk.rebasePlan(phoneBase, phoneMine, phoneGate, 'series30').conflicts.length === 1);
  const phoneDesc = dk.describeConflict('resident', residentOf(phoneGate), residentOf(phoneMine));
  assert.deepEqual(phoneDesc, { gate: 'stored device phone bytes', mine: 'none' });
  assert.ok(!phoneDesc.gate.includes('55aa77bb') && !phoneDesc.mine.includes('a1b2c3d4'));
});

test('shown-without-phone entries stay byte-identical on unchanged/unrelated edits and only clear 0x20 on real shown-dependent changes', () => {
  const makeShownWithoutPhoneBoard = () => {
    const bufs = synthGate();
    // 101: Lee, K (shown, has phone 5550101)
    // 102: Office (shown 0x20 on gate, NO phone digits, WITH a phone.bin record)
    bufs.names.write('Office'.padEnd(15, ' '), 0xf80 + 20, 15, 'latin1');
    bufs.names[0xf80 + 20 + 15] = 0x20;
    bufs.names.write(' 102', 0xf80 + 20 + 16, 4, 'latin1');
    bufs.phone.set([0xf1, 0x02, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x01, 0xff], 10);
    // 103: Pool House (shown 0x20 on gate, NO phone.bin record at all)
    bufs.names.write('Pool House'.padEnd(15, ' '), 0xf80 + 40, 15, 'latin1');
    bufs.names[0xf80 + 40 + 15] = 0x20;
    bufs.names.write(' 103', 0xf80 + 40 + 16, 4, 'latin1');
    // 104: Zed, M (hidden 0x00, no phone, with phone.bin record)
    bufs.names.write('Zed, M'.padEnd(15, ' '), 0xf80 + 60, 15, 'latin1');
    bufs.names[0xf80 + 60 + 15] = 0x00;
    bufs.names.write(' 104', 0xf80 + 60 + 16, 4, 'latin1');
    bufs.phone.set([0xf1, 0x04, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x01, 0xff], 20);
    const tidied = dk.tidyBoard(bufs);
    const files: dk.BoardFiles = {
      'names.bin': Buffer.from(tidied.names),
      'phone.bin': Buffer.from(tidied.phone),
      'cards.bin': Buffer.from(tidied.cards),
    };
    return { files, mode: tidied.areaCodeMode };
  };

  const flagOf = (files: dk.BoardFiles, mode: dk.AreaCodeMode | null, code: string) =>
    must(
      dk
        .parseNamesBin(must(files['names.bin']), mode)
        .directory.find((entry) => entry.directoryCode === code),
    ).flag;

  for (const adapter of [series30Adapter, series4eAdapter]) {
    const { files: base, mode } = makeShownWithoutPhoneBoard();

    // 1. Unchanged full-form save on shown-without-phone (with or without phone.bin record) is byte-identical.
    for (const [code, name, securityLevel] of [
      ['102', 'Office', 1],
      ['103', 'Pool House', ''],
    ] as const) {
      const same = adapter.directory.updateResident(
        base,
        mode,
        code,
        {
          name,
          phone: '',
          areaCode: '',
          hidden: false,
          vendor: false,
          entryCode: '',
          securityLevel,
          cards: [],
        },
        {},
      );
      assert.ok(must(same.files['names.bin']).equals(must(base['names.bin'])));
      assert.ok(must(same.files['phone.bin']).equals(must(base['phone.bin'])));
      assert.ok(must(same.files['cards.bin']).equals(must(base['cards.bin'])));
    }

    // 2. Unrelated edit (entryCode) keeps 0x20 set AND leaves names.bin (including 0xF8-0xFA pointer) byte-identical.
    for (const code of ['102', '103']) {
      const edited = adapter.directory.updateResident(base, mode, code, { entryCode: '4321' }, {});
      assert.equal(flagOf(edited.files, edited.mode, code), 0x20);
      assert.ok(must(edited.files['names.bin']).equals(must(base['names.bin'])));
      assert.ok(must(edited.files['cards.bin']).equals(must(base['cards.bin'])));
    }

    // 3. Non-blank rename keeps 0x20 set; a name that truncates to 15 spaces clears 0x20.
    const renamed = adapter.directory.updateResident(
      base,
      mode,
      '102',
      { name: 'Main Office' },
      {},
    );
    assert.equal(flagOf(renamed.files, renamed.mode, '102'), 0x20);
    const truncatedBlank = adapter.directory.updateResident(
      base,
      mode,
      '102',
      { name: `${' '.repeat(15)}X` },
      {},
    );
    assert.equal(flagOf(truncatedBlank.files, truncatedBlank.mode, '102'), 0x00);

    // 4. Adding a phone to an already-hidden resident keeps them hidden (0x00).
    const hiddenWithPhone = adapter.directory.updateResident(
      base,
      mode,
      '104',
      { phone: '5550199' },
      {},
    );
    assert.equal(flagOf(hiddenWithPhone.files, hiddenWithPhone.mode, '104'), 0x00);

    // 5. Clearing name clears 0x20 — even when the entry has no phone.bin record (code 103).
    for (const code of ['102', '103']) {
      const clearedName = adapter.directory.updateResident(base, mode, code, { name: '' }, {});
      assert.equal(flagOf(clearedName.files, clearedName.mode, code), 0x00);
    }

    // 6. Clearing phone on a shown-with-phone entry clears 0x20.
    const clearedPhone = adapter.directory.updateResident(base, mode, '101', { phone: '' }, {});
    assert.equal(flagOf(clearedPhone.files, clearedPhone.mode, '101'), 0x00);

    // 7. Turning a shown entry into a vendor clears 0x20 (leaves 0x01) — including non-boolean truthy vendor and no phone record.
    for (const code of ['102', '103']) {
      const asVendor = adapter.directory.updateResident(base, mode, code, { vendor: true }, {});
      assert.equal(flagOf(asVendor.files, asVendor.mode, code), 0x01);
    }
    const truthyVendor = adapter.directory.updateResident(base, mode, '102', { vendor: 1 }, {});
    assert.equal(flagOf(truthyVendor.files, truthyVendor.mode, '102'), 0x01);

    // 8. Explicit hidden: true clears 0x20; hidden: false on hidden-without-phone stays hidden AND preserves names.bin pointer byte-for-byte.
    const explicitHide = adapter.directory.updateResident(base, mode, '102', { hidden: true }, {});
    assert.equal(flagOf(explicitHide.files, explicitHide.mode, '102'), 0x00);
    const cannotShowNoPhone = adapter.directory.updateResident(
      base,
      mode,
      '104',
      { hidden: false },
      {},
    );
    assert.equal(flagOf(cannotShowNoPhone.files, cannotShowNoPhone.mode, '104'), 0x00);
    assert.ok(must(cannotShowNoPhone.files['names.bin']).equals(must(base['names.bin'])));

    // 8b. Even on a board with zero shown entries and a custom pointer, denied hidden: false leaves names.bin byte-identical.
    const allHiddenNames = Buffer.from(must(base['names.bin']));
    for (let i = 0; i < 4; i++) allHiddenNames[0xf80 + i * 20 + 15] = 0x00;
    allHiddenNames.set([0x00, 0x12, 0x34], dk.NAMES_MIDDLE_POINTER_OFFSET);
    const allHiddenBase: dk.BoardFiles = { ...base, 'names.bin': allHiddenNames };
    const deniedAllHidden = adapter.directory.updateResident(
      allHiddenBase,
      mode,
      '104',
      { hidden: false },
      {},
    );
    assert.ok(must(deniedAllHidden.files['names.bin']).equals(allHiddenNames));

    // 8c. Orphan phone.bin/cards.bin-only codes (no names.bin directory entry) still fail with 404 instead of no-oping or creating.
    const orphanPhone = Buffer.from(must(base['phone.bin']));
    orphanPhone.set([0xf1, 0x99, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x01, 0xff], 30);
    assert.throws(
      () =>
        adapter.directory.updateResident(
          { ...base, 'phone.bin': orphanPhone },
          mode,
          '199',
          { name: '', phone: '' },
          {},
        ),
      (err: Error & { status?: number }) => err.status === 404,
    );
    const orphanCards = Buffer.from(must(base['cards.bin']));
    orphanCards.set([0x01, 0xf5, 0xf1, 0x98], 8); // card 501 owned by orphan code 198 with no names.bin entry
    const orphanCardImport = adapter.directory.importResidents(
      { ...base, 'cards.bin': orphanCards },
      mode,
      [{ directoryCode: '198', name: 'Ghost, G', cards: ['00501'] }],
      { editOpts: {} },
    );
    assert.equal(orphanCardImport.errors.length, 1);
    assert.match(must(orphanCardImport.errors[0]).error, /No directory entry/);

    // 9. Bulk setSecurityLevel leaves names.bin (including 0x20 and middle pointer) and cards.bin byte-identical.
    const bulk = adapter.directory.bulkResidents(base, mode, 'setSecurityLevel', ['102', '103'], {
      securityLevel: 2,
      editOpts: {},
    });
    assert.equal(flagOf(bulk.files, bulk.mode, '102'), 0x20);
    assert.equal(flagOf(bulk.files, bulk.mode, '103'), 0x20);
    assert.ok(must(bulk.files['names.bin']).equals(must(base['names.bin'])));
    assert.ok(must(bulk.files['cards.bin']).equals(must(base['cards.bin'])));

    // 10. CSV/JSON import updating a shown-without-phone entry keeps 0x20 and names.bin byte-identical.
    const noopImport = adapter.directory.importResidents(
      base,
      mode,
      [{ directoryCode: '102', name: 'Office', phone: '' }],
      { editOpts: {} },
    );
    assert.equal(noopImport.errors.length, 0);
    assert.ok(must(noopImport.files['names.bin']).equals(must(base['names.bin'])));
    assert.ok(must(noopImport.files['phone.bin']).equals(must(base['phone.bin'])));
    assert.ok(must(noopImport.files['cards.bin']).equals(must(base['cards.bin'])));

    const codeOnlyImport = adapter.directory.importResidents(
      base,
      mode,
      [{ directoryCode: '103', entryCode: '5678' }],
      { editOpts: {} },
    );
    assert.equal(codeOnlyImport.errors.length, 0);
    assert.equal(flagOf(codeOnlyImport.files, codeOnlyImport.mode, '103'), 0x20);
    assert.ok(must(codeOnlyImport.files['names.bin']).equals(must(base['names.bin'])));

    const hideViaImport = adapter.directory.importResidents(
      base,
      mode,
      [{ directoryCode: '103', vendor: true }],
      { editOpts: {} },
    );
    assert.equal(hideViaImport.errors.length, 0);
    assert.equal(flagOf(hideViaImport.files, hideViaImport.mode, '103'), 0x01);
  }
});
