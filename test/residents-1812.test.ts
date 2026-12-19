// Run with: node --test test/residents-1812.test.ts
// Hand-built byte vectors at BITMAP-1812.md offsets verifying the 100-slot 1812 resident/device codec.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  RESIDENTS_OFFSET,
  RESIDENT_DEV_TYPE_OFF,
  RESIDENT_DEVICE_OFF,
  RESIDENT_DIR_CODE_OFF,
  RESIDENT_NAME_SIZE,
  RESIDENT_PAD_OFF,
  RESIDENT_PHONE_OFF,
  RESIDENT_PHONE_SIZE,
  RESIDENT_STRIDE,
  RESIDENT_TZ_MORH_OFF,
  SERIES1812_ENTRY_CODE_DIGITS,
  blankData1812,
  slotOffset1812,
} from '../src/board-1812.ts';
import {
  addEntry1812,
  applyResidentEdit1812,
  deleteResident1812,
  deviceSlotHolds1812,
  emptySlots1812,
  findDuplicates1812,
  generateEntryCode1812,
  isSlotEmpty1812,
  isWeakEntryCode1812,
  portalEligible1812,
  residentCounts1812,
  residentRows1812,
  workingResidents1812,
} from '../src/residents-1812.ts';

// Hand-writes a raw 1812 slot directly at disassembly offsets (without using residents-1812 encoders).
function writeRawSlot(
  buf: Buffer,
  slot: number,
  spec: {
    name?: string;
    dirCodeByte: number;
    phone?: string;
    devTypeByte: number;
    deviceRaw?: number;
    tzMorh?: number;
    pad?: [number, number];
  },
): void {
  const offset = RESIDENTS_OFFSET + slot * RESIDENT_STRIDE;
  buf.fill(0x00, offset, offset + RESIDENT_NAME_SIZE);
  if (spec.name) buf.write(spec.name, offset, RESIDENT_NAME_SIZE, 'latin1');
  buf[offset + RESIDENT_DIR_CODE_OFF] = spec.dirCodeByte;
  buf.fill(0x00, offset + RESIDENT_PHONE_OFF, offset + RESIDENT_PHONE_OFF + RESIDENT_PHONE_SIZE);
  if (spec.phone) buf.write(spec.phone, offset + RESIDENT_PHONE_OFF, RESIDENT_PHONE_SIZE, 'latin1');
  buf[offset + RESIDENT_DEV_TYPE_OFF] = spec.devTypeByte;
  const dev = spec.deviceRaw ?? 0xffffff;
  buf[offset + RESIDENT_DEVICE_OFF] = dev & 0xff;
  buf[offset + RESIDENT_DEVICE_OFF + 1] = (dev >> 8) & 0xff;
  buf[offset + RESIDENT_DEVICE_OFF + 2] = (dev >> 16) & 0xff;
  buf[offset + RESIDENT_TZ_MORH_OFF] = spec.tzMorh ?? 0x00;
  if (spec.pad) {
    buf[offset + RESIDENT_PAD_OFF] = spec.pad[0];
    buf[offset + RESIDENT_PAD_OFF + 1] = spec.pad[1];
  }
}

test('decodes hand-built access_code 0x00007B -> "00123", 6-digit value, and device-only dev-51..dev-100', () => {
  const buf = blankData1812();
  // Slot 0 ('01'): access_code 0x00007B (123) -> "00123", T1|T2 (0x06), Hold (0x80) => 0x86
  writeRawSlot(buf, 0, {
    name: 'ALICE SAMPLE',
    dirCodeByte: 1,
    devTypeByte: 2,
    deviceRaw: 0x00007b,
    tzMorh: 0x86,
    pad: [0xaa, 0x55],
  });
  // Slot 23 ('24'): DirCode 24, 6-digit access_code 123456 (0x01E240), phone allowed
  writeRawSlot(buf, 23, {
    name: 'BOB SAMPLE',
    dirCodeByte: 24,
    phone: '555-0100',
    devTypeByte: 2,
    deviceRaw: 123456,
    tzMorh: 0x01, // T0 momentary
  });
  // Slot 50 ('dev-51'): device-only card 4242, DirCode 0xFF
  writeRawSlot(buf, 50, {
    name: 'GATE FOB',
    dirCodeByte: 0xff,
    devTypeByte: 0,
    deviceRaw: 4242,
    tzMorh: 0x08, // T3 momentary
  });

  const decoded = residentRows1812(buf);
  assert.equal(decoded.baseOk, true);
  assert.equal(decoded.anomalies.length, 0);
  assert.equal(decoded.rows.length, 3);

  const [alice, bob, fob] = decoded.rows;
  assert.equal(alice.directoryCode, '01');
  assert.equal(alice.type, 'Resident');
  assert.equal(alice.deviceOnly, false);
  assert.equal(alice.dirCodeByte, 1);
  assert.equal(alice.devType, 'access_code');
  assert.equal(alice.deviceNumber, '00123');
  assert.equal(alice.entryCode, '00123');
  assert.deepEqual(alice.timeZones, [1, 2]);
  assert.equal(alice.relayMode, 'hold');
  assert.equal(alice.entryOffset, slotOffset1812(0));

  assert.equal(bob.directoryCode, '24');
  assert.equal(bob.phone, '555-0100');
  assert.equal(bob.deviceNumber, '123456');
  assert.equal(bob.entryCode, '123456');
  assert.deepEqual(bob.timeZones, [0]);
  assert.equal(bob.relayMode, 'momentary');

  assert.equal(fob.directoryCode, 'dev-51');
  assert.equal(fob.type, 'Device');
  assert.equal(fob.deviceOnly, true);
  assert.equal(fob.dirCodeByte, 0xff);
  assert.equal(fob.devType, 'card');
  assert.equal(fob.deviceNumber, '4242');
  assert.deepEqual(fob.cards, ['4242']);
  assert.equal(fob.entryCode, '');
  assert.equal(fob.phone, '');

  assert.equal(portalEligible1812(alice), true);
  assert.equal(portalEligible1812(fob), false);
  assert.equal(deviceSlotHolds1812(alice), false);
  assert.equal(deviceSlotHolds1812(fob), true);
  assert.equal(deviceSlotHolds1812({ type: 'Resident', deviceOnly: false, devType: 'transmitter' }), true);
  assert.equal(deviceSlotHolds1812({ type: 'Resident', deviceOnly: false, devType: 'other' }), true);
  assert.equal(deviceSlotHolds1812({ type: 'Resident', deviceOnly: false, devType: '' }), false);

  const counts = residentCounts1812(buf);
  assert.deepEqual(counts, { residentsCount: 2, cardsCount: 3 });

  const working = workingResidents1812(buf);
  assert.equal(working.baseOk, true);
  assert.equal(working.residents.length, 3);
  assert.equal(working.residents[0].deviceNumber, '00123');
});

test('empty slot with DevType 0xFF and DirCode 0x00 stays empty with stale bytes preserved', () => {
  const buf = blankData1812();
  writeRawSlot(buf, 4, {
    name: 'STALE NAME',
    dirCodeByte: 0x00,
    phone: '555-9999',
    devTypeByte: 0xff,
    deviceRaw: 0xffffff,
    tzMorh: 0x00,
    pad: [0x12, 0x34],
  });
  const staleOffset = slotOffset1812(4);
  const originalSlice = Buffer.from(buf.subarray(staleOffset, staleOffset + RESIDENT_STRIDE));

  assert.equal(isSlotEmpty1812(buf, 4), true);
  const decoded = residentRows1812(buf);
  assert.equal(decoded.rows.length, 0);
  assert.equal(decoded.anomalies.length, 0);
  assert.equal(decoded.baseOk, true);
  assert.ok(emptySlots1812(buf).includes('05'));

  // Editing another slot leaves the empty slot's raw stale bytes untouched.
  const edited = addEntry1812(buf, { directoryCode: '01', name: 'CAROL', devType: 'access_code', deviceNumber: '48291' });
  assert.deepEqual(edited.subarray(staleOffset, staleOffset + RESIDENT_STRIDE), originalSlice);
});

test('populated slot 0..49 with dirCodeByte !== slot + 1 is decoded and fails baseOk', () => {
  const buf = blankData1812();
  writeRawSlot(buf, 2, {
    name: 'DRIFTED SLOT',
    dirCodeByte: 7, // expected 3
    devTypeByte: 2,
    deviceRaw: 55123,
  });

  const decoded = residentRows1812(buf);
  assert.equal(decoded.baseOk, false);
  assert.equal(decoded.anomalies.length, 1);
  assert.equal(decoded.anomalies[0].slotIndex, 2);
  assert.equal(decoded.anomalies[0].directoryCode, '03');
  assert.equal(decoded.anomalies[0].expectedDirCode, 3);
  assert.equal(decoded.anomalies[0].actualDirCode, 7);
  assert.equal(decoded.rows[0].dirCodeByte, 7);

  assert.equal(workingResidents1812(buf).baseOk, false);
});

test('phone allowed only on DirCode 24..50 and validated for length/characters', () => {
  const buf = blankData1812();
  assert.throws(
    () => addEntry1812(buf, { directoryCode: '23', name: 'TOO LOW', phone: '555-0100' }),
    /24\.\.50/,
  );
  assert.throws(
    () => addEntry1812(buf, { directoryCode: '01', name: 'SLOT ONE', phone: '555-0100' }),
    /24\.\.50/,
  );
  assert.throws(
    () => addEntry1812(buf, { directoryCode: 'dev-51', devType: 'card', deviceNumber: '123', phone: '555-0100' }),
    /cannot store a phone/,
  );
  assert.throws(
    () => addEntry1812(buf, { directoryCode: '24', name: 'BAD CHAR', phone: '555-0100x' }),
    /digits/,
  );
  assert.throws(
    () => addEntry1812(buf, { directoryCode: '24', name: 'TOO LONG', phone: '123456789012345678901' }),
    /at most 20/,
  );

  const ok = addEntry1812(buf, { directoryCode: '24', name: 'OK PHONE', phone: '1(555)010-2345*#,' });
  const row24 = residentRows1812(ok).rows[0];
  assert.equal(row24.phone, '1(555)010-2345*#,');
  const ok50 = addEntry1812(ok, { directoryCode: '50', name: 'LAST DIR', phone: '555-0199' });
  assert.equal(residentRows1812(ok50).rows[1].phone, '555-0199');
});

test('device bounds and T0..T6 mutual exclusion are enforced', () => {
  const buf = blankData1812();
  assert.throws(
    () => addEntry1812(buf, { directoryCode: '01', name: 'BAD CARD', devType: 'card', deviceNumber: '65536' }),
    /0\.\.65535/,
  );
  assert.throws(
    () => addEntry1812(buf, { directoryCode: '01', name: 'BAD TX', devType: 'transmitter', deviceNumber: '65536' }),
    /0\.\.65535/,
  );
  assert.throws(
    () => addEntry1812(buf, { directoryCode: '01', name: 'BAD CODE', devType: 'access_code', deviceNumber: '16777215' }),
    /0\.\.16777214/,
  );
  assert.throws(
    () => addEntry1812(buf, { directoryCode: '01', name: 'BAD TZ0', timeZones: [0, 1] }),
    /T0 cannot be combined/,
  );
  assert.throws(
    () => addEntry1812(buf, { directoryCode: '01', name: 'BAD TZMIX', timeZones: [1, 3] }),
    /T1\/T2 cannot be combined/,
  );

  const ok = addEntry1812(buf, {
    directoryCode: '01',
    name: 'VALID MAX',
    devType: 'other',
    deviceNumber: '16777214',
    timeZones: [3, 6],
    relayMode: 'hold',
  });
  const row = residentRows1812(ok).rows[0];
  assert.equal(row.devType, 'other');
  assert.equal(row.deviceNumber, '16777214');
  assert.deepEqual(row.timeZones, [3, 6]);
  assert.equal(row.relayMode, 'hold');
});

test('duplicate detection catches (devType, deviceNumber) and duplicate dirCodeByte', () => {
  const buf = blankData1812();
  writeRawSlot(buf, 0, { name: 'ONE', dirCodeByte: 1, devTypeByte: 2, deviceRaw: 123 });
  writeRawSlot(buf, 1, { name: 'TWO', dirCodeByte: 1, devTypeByte: 2, deviceRaw: 123 });
  writeRawSlot(buf, 50, { name: 'FOB A', dirCodeByte: 0xff, devTypeByte: 0, deviceRaw: 900 });
  writeRawSlot(buf, 51, { name: 'FOB B', dirCodeByte: 0xff, devTypeByte: 1, deviceRaw: 900 }); // different devType -> not dup

  const dups = findDuplicates1812(buf);
  assert.equal(dups.length, 2);
  assert.equal(dups[0].kind, 'directoryCode');
  assert.equal(dups[0].value, '01');
  assert.equal(dups[1].kind, 'device');
  assert.equal(dups[1].devType, 'access_code');
  assert.equal(dups[1].value, '00123');

  // Edits refuse creating duplicate devices.
  assert.throws(
    () => addEntry1812(buf, { directoryCode: '03', name: 'THREE', devType: 'card', deviceNumber: '900' }),
    /already assigned/,
  );
});

test('add/edit/delete/remove round-trip byte-exact against base and preserve padding', () => {
  const base = blankData1812();
  const offset0 = slotOffset1812(0);
  base[offset0 + RESIDENT_PAD_OFF] = 0xde;
  base[offset0 + RESIDENT_PAD_OFF + 1] = 0xad;

  const added = addEntry1812(base, {
    name: 'EVE SAMPLE',
    devType: 'access_code',
    deviceNumber: '123',
    timeZones: [1, 2],
    relayMode: 'momentary',
  });
  assert.equal(added[offset0 + RESIDENT_PAD_OFF], 0xde);
  assert.equal(added[offset0 + RESIDENT_PAD_OFF + 1], 0xad);
  assert.equal(residentRows1812(added).rows[0].directoryCode, '01');
  assert.equal(residentRows1812(added).rows[0].deviceNumber, '00123');

  const edited = applyResidentEdit1812(added, {
    directoryCode: '01',
    name: 'EVE UPDATED',
    relayMode: 'hold',
    timeZones: [4, 5],
  });
  const updatedRow = residentRows1812(edited).rows[0];
  assert.equal(updatedRow.name, 'EVE UPDATED');
  assert.equal(updatedRow.deviceNumber, '00123');
  assert.deepEqual(updatedRow.timeZones, [4, 5]);
  assert.equal(updatedRow.relayMode, 'hold');
  assert.equal(edited[offset0 + RESIDENT_PAD_OFF], 0xde);
  assert.equal(edited[offset0 + RESIDENT_PAD_OFF + 1], 0xad);

  const deleted = deleteResident1812(edited, '01');
  assert.deepEqual(deleted, base);

  const addedAgain = addEntry1812(base, { directoryCode: 'dev-100', devType: 'card', deviceNumber: '777' });
  const removed = deleteResident1812(addedAgain, 'dev-100');
  assert.deepEqual(removed, base);
  assert.equal(emptySlots1812(removed).length, 100);
});

test('non-scalar inputs and invalid timeZones entries are rejected with HTTP 400 (G-14)', () => {
  const base = blankData1812();
  const seeded = addEntry1812(base, { directoryCode: '01', name: 'Test User', devType: 'card', deviceNumber: '123' });
  for (const badName of [{ bad: 1 }, ['x'], true]) {
    assert.throws(
      () => applyResidentEdit1812(seeded, { directoryCode: '01', name: badName }),
      (err: { status?: number; message?: string }) => err.status === 400 && /Name must be text or a number/.test(err.message ?? ''),
    );
  }
  for (const badPhone of [{ bad: 1 }, ['555'], false]) {
    assert.throws(
      () => applyResidentEdit1812(seeded, { directoryCode: '01', phone: badPhone }),
      (err: { status?: number; message?: string }) => err.status === 400 && /Phone number must be text or a number/.test(err.message ?? ''),
    );
  }
  for (const badTz of [[null], [''], [false], [true], [Number.NaN], [0, 1, 2, 3, 4, 5, 6, 7]]) {
    assert.throws(
      () => applyResidentEdit1812(seeded, { directoryCode: '01', timeZones: badTz }),
      (err: { status?: number; message?: string }) => err.status === 400 && /time zone|integers 0\.\.6/i.test(err.message ?? ''),
    );
  }
});

test('5-digit entry code generator and weak-code rules', () => {
  assert.equal(SERIES1812_ENTRY_CODE_DIGITS, 5);
  assert.equal(isWeakEntryCode1812('1234'), true);
  assert.equal(isWeakEntryCode1812('123456'), true);
  assert.equal(isWeakEntryCode1812('00000'), true);
  assert.equal(isWeakEntryCode1812('12345'), true);
  assert.equal(isWeakEntryCode1812('54321'), true);
  assert.equal(isWeakEntryCode1812('12321'), true);
  assert.equal(isWeakEntryCode1812('11112'), true);
  assert.equal(isWeakEntryCode1812('48291'), false);

  for (let i = 0; i < 20; i++) {
    const code = generateEntryCode1812(['48291', '123']);
    assert.match(code, /^\d{5}$/);
    assert.notEqual(code, '48291');
    assert.notEqual(code, '00123');
    assert.equal(isWeakEntryCode1812(code), false);
  }
});
