// Run with: node --test test/residents-1812.test.ts
// Hand-built byte vectors at BITMAP-1812.md offsets verifying the 100-slot 1812 resident/device codec.
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { must } from './helpers/assert.ts';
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
  DATA1812_FILE,
  SERIES1812_ENTRY_CODE_DIGITS,
  blankData1812,
  coveredOffsets1812,
  extraBytes1812,
  slotOffset1812,
} from '../src/board-1812.ts';
import { series1812Adapter } from '../src/families/series1812.ts';
import { generateSafeEntryCode, isWeakEntryCode } from '../src/entry-codes.ts';
import {
  addEntry1812,
  applyResidentEdit1812,
  deleteResident1812,
  deviceSlotHolds1812,
  emptySlots1812,
  findDuplicates1812,
  isSlotEmpty1812,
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

  const alice = must(decoded.rows[0]);
  const bob = must(decoded.rows[1]);
  const fob = must(decoded.rows[2]);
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
  assert.equal(
    deviceSlotHolds1812({ type: 'Resident', deviceOnly: false, devType: 'transmitter' }),
    true,
  );
  assert.equal(
    deviceSlotHolds1812({ type: 'Resident', deviceOnly: false, devType: 'other' }),
    true,
  );
  assert.equal(deviceSlotHolds1812({ type: 'Resident', deviceOnly: false, devType: '' }), false);

  const counts = residentCounts1812(buf);
  assert.deepEqual(counts, { residentsCount: 2, cardsCount: 3 });

  const working = workingResidents1812(buf);
  assert.equal(working.baseOk, true);
  assert.equal(working.residents.length, 3);
  assert.equal(must(working.residents[0]).deviceNumber, '00123');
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
  const edited = addEntry1812(buf, {
    directoryCode: '01',
    name: 'CAROL',
    devType: 'access_code',
    deviceNumber: '48291',
  });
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
  const anom0 = must(decoded.anomalies[0]);
  assert.equal(anom0.slotIndex, 2);
  assert.equal(anom0.directoryCode, '03');
  assert.equal(anom0.expectedDirCode, 3);
  assert.equal(anom0.actualDirCode, 7);
  assert.equal(must(decoded.rows[0]).dirCodeByte, 7);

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
    () =>
      addEntry1812(buf, {
        directoryCode: 'dev-51',
        devType: 'card',
        deviceNumber: '123',
        phone: '555-0100',
      }),
    /cannot store a phone/,
  );
  assert.throws(
    () => addEntry1812(buf, { directoryCode: '24', name: 'BAD CHAR', phone: '555-0100x' }),
    /digits/,
  );
  assert.throws(
    () =>
      addEntry1812(buf, { directoryCode: '24', name: 'TOO LONG', phone: '123456789012345678901' }),
    /at most 20/,
  );

  const ok = addEntry1812(buf, {
    directoryCode: '24',
    name: 'OK PHONE',
    phone: '1(555)010-2345*#,',
  });
  const row24 = must(residentRows1812(ok).rows[0]);
  assert.equal(row24.phone, '1(555)010-2345*#,');
  const ok50 = addEntry1812(ok, { directoryCode: '50', name: 'LAST DIR', phone: '555-0199' });
  assert.equal(must(residentRows1812(ok50).rows[1]).phone, '555-0199');
});

test('device bounds and T0..T6 mutual exclusion are enforced', () => {
  const buf = blankData1812();
  assert.throws(
    () =>
      addEntry1812(buf, {
        directoryCode: '01',
        name: 'BAD CARD',
        devType: 'card',
        deviceNumber: '65536',
      }),
    /0\.\.65535/,
  );
  assert.throws(
    () =>
      addEntry1812(buf, {
        directoryCode: '01',
        name: 'BAD TX',
        devType: 'transmitter',
        deviceNumber: '65536',
      }),
    /0\.\.65535/,
  );
  assert.throws(
    () =>
      addEntry1812(buf, {
        directoryCode: '01',
        name: 'BAD CODE',
        devType: 'access_code',
        deviceNumber: '16777215',
      }),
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
  const row = must(residentRows1812(ok).rows[0]);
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
  const dup0 = must(dups[0]);
  const dup1 = must(dups[1]);
  assert.equal(dup0.kind, 'directoryCode');
  assert.equal(dup0.value, '01');
  assert.equal(dup1.kind, 'device');
  assert.equal(dup1.devType, 'access_code');
  assert.equal(dup1.value, '00123');

  // Edits refuse creating duplicate devices.
  assert.throws(
    () =>
      addEntry1812(buf, {
        directoryCode: '03',
        name: 'THREE',
        devType: 'card',
        deviceNumber: '900',
      }),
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
  const addedRow0 = must(residentRows1812(added).rows[0]);
  assert.equal(addedRow0.directoryCode, '01');
  assert.equal(addedRow0.deviceNumber, '00123');

  const edited = applyResidentEdit1812(added, {
    directoryCode: '01',
    name: 'EVE UPDATED',
    relayMode: 'hold',
    timeZones: [4, 5],
  });
  const updatedRow = must(residentRows1812(edited).rows[0]);
  assert.equal(updatedRow.name, 'EVE UPDATED');
  assert.equal(updatedRow.deviceNumber, '00123');
  assert.deepEqual(updatedRow.timeZones, [4, 5]);
  assert.equal(updatedRow.relayMode, 'hold');
  assert.equal(edited[offset0 + RESIDENT_PAD_OFF], 0xde);
  assert.equal(edited[offset0 + RESIDENT_PAD_OFF + 1], 0xad);

  const deleted = deleteResident1812(edited, '01');
  assert.deepEqual(deleted, base);

  const addedAgain = addEntry1812(base, {
    directoryCode: 'dev-100',
    devType: 'card',
    deviceNumber: '777',
  });
  const removed = deleteResident1812(addedAgain, 'dev-100');
  assert.deepEqual(removed, base);
  assert.equal(emptySlots1812(removed).length, 100);
});

test('non-scalar inputs and invalid timeZones entries are rejected with HTTP 400 (G-14)', () => {
  const base = blankData1812();
  const seeded = addEntry1812(base, {
    directoryCode: '01',
    name: 'Test User',
    devType: 'card',
    deviceNumber: '123',
  });
  for (const badName of [{ bad: 1 }, ['x'], true]) {
    assert.throws(
      () => applyResidentEdit1812(seeded, { directoryCode: '01', name: badName }),
      (err: { status?: number; message?: string }) =>
        err.status === 400 && /Name must be text or a number/.test(err.message ?? ''),
    );
  }
  for (const badPhone of [{ bad: 1 }, ['555'], false]) {
    assert.throws(
      () => applyResidentEdit1812(seeded, { directoryCode: '01', phone: badPhone }),
      (err: { status?: number; message?: string }) =>
        err.status === 400 && /Phone number must be text or a number/.test(err.message ?? ''),
    );
  }
  for (const badTz of [[null], [''], [false], [true], [Number.NaN], [0, 1, 2, 3, 4, 5, 6, 7]]) {
    assert.throws(
      () => applyResidentEdit1812(seeded, { directoryCode: '01', timeZones: badTz }),
      (err: { status?: number; message?: string }) =>
        err.status === 400 && /time zone|integers 0\.\.6/i.test(err.message ?? ''),
    );
  }
});

// Makes `crypto.getRandomValues` return the given values in order, repeating the last one when exhausted.
function stubRandomValues(values: number[]): void {
  let next = 0;
  const stub = (array: Uint32Array): Uint32Array => {
    array[0] = must(values[Math.min(next, values.length - 1)]);
    next++;
    return array;
  };
  mock.method(
    globalThis.crypto,
    'getRandomValues',
    stub as unknown as typeof globalThis.crypto.getRandomValues,
  );
}

test('shared weak-code rules cover 4-digit and 5-digit patterns', () => {
  for (const bad of [
    '0000',
    '1111',
    '1234',
    '4321',
    '1212',
    '1122',
    '1221',
    '2026',
    '2000',
    '2035',
    '2580',
    '0852',
    '1999',
    '0001',
  ]) {
    assert.equal(isWeakEntryCode(bad, 4), true, `${bad} should be weak for 4 digits`);
  }
  for (const good of ['4829', '2036', '7391']) {
    assert.equal(isWeakEntryCode(good, 4), false, `${good} should be safe for 4 digits`);
  }
  assert.equal(SERIES1812_ENTRY_CODE_DIGITS, 5);
  for (const bad of [
    '00000',
    '11111',
    '12345',
    '54321',
    '12321',
    '11112',
    '21111',
    '12340',
    '97531',
    '25800',
    '02580',
    '08520',
    '11222',
    '22111',
    '11122',
    '33322',
    '12121',
    '01010',
    '1234',
    '123456',
  ]) {
    assert.equal(isWeakEntryCode(bad, 5), true, `${bad} should be weak for 5 digits`);
  }
  for (const good of ['48291', '73915', '11233', '58200']) {
    assert.equal(isWeakEntryCode(good, 5), false, `${good} should be safe for 5 digits`);
  }
  // Length and charset mismatches are always weak.
  assert.equal(isWeakEntryCode('48291', 4), true);
  assert.equal(isWeakEntryCode('4829', 5), true);
  assert.equal(isWeakEntryCode('48a91', 5), true);
});

test('shared generator never returns weak, taken, or wrong-length codes', () => {
  for (const digits of [4, 5]) {
    const taken = digits === 4 ? ['4827', '7391'] : ['48291', '73915', '123'];
    for (let i = 0; i < 300; i++) {
      const code = generateSafeEntryCode(taken, digits);
      assert.equal(code.length, digits);
      assert.match(code, /^\d+$/);
      assert.equal(isWeakEntryCode(code, digits), false, `${code} is weak`);
      assert.ok(!taken.some((used) => used.padStart(digits, '0') === code), `${code} is taken`);
    }
  }
});

test('shared generator rerolls weak and taken random candidates', (t) => {
  t.after(() => mock.restoreAll());
  // 4-digit: 1111 and 2580 are weak, 4827 is taken, 6193 is accepted.
  stubRandomValues([1111, 2580, 4827, 6193]);
  assert.equal(generateSafeEntryCode(['4827'], 4), '6193');
  mock.restoreAll();
  // 5-digit: 25800 and 11222 are weak, 48291 is taken, 00123 is taken as the short code '123', 73915 is accepted.
  stubRandomValues([25800, 11222, 48291, 123, 73915]);
  assert.equal(generateSafeEntryCode(['48291', '123'], 5), '73915');
});

test('shared generator falls back to a scan, then to weak codes, then throws', (t) => {
  t.after(() => mock.restoreAll());
  // Random draws always land on a weak code, so only the fallback scans can succeed.
  stubRandomValues([0]);
  for (const [digits, safe, weak] of [
    [4, '4829', '2580'],
    [5, '48291', '25800'],
  ] as const) {
    const everyCode = Array.from({ length: 10 ** digits }, (_, n) =>
      String(n).padStart(digits, '0'),
    );
    // Only one safe code left: the linear scan finds it.
    assert.equal(
      generateSafeEntryCode(
        everyCode.filter((c) => c !== safe),
        digits,
      ),
      safe,
    );
    // Only a weak code left: the last-resort scan still returns it, unused and of the right length.
    const fallback = generateSafeEntryCode(
      everyCode.filter((c) => c !== weak),
      digits,
    );
    assert.equal(fallback, weak);
    // Nothing left at all.
    assert.throws(
      () => generateSafeEntryCode(everyCode, digits),
      new RegExp(`No unused ${digits}-digit entry codes remain`),
    );
  }
});

test('F9: device-only phone bytes are covered on populated slots, preserved via rawDevicePhone, and cleared on delete', () => {
  const off = slotOffset1812(50) + RESIDENT_PHONE_OFF;
  const offKey = off.toString(16).padStart(4, '0');
  const makeSlotWithPhone = (bytes: Buffer) => {
    const img = addEntry1812(blankData1812(), {
      slotIndex: 50,
      name: 'Gate Fob',
      devType: 'card',
      deviceNumber: '12345',
    });
    bytes.copy(img, off);
    return img;
  };

  // addEntry1812 zero-fills phone range for new device-only entries.
  const allZero = addEntry1812(blankData1812(), {
    slotIndex: 50,
    name: 'Gate Fob',
    devType: 'card',
    deviceNumber: '12345',
  });
  assert.deepEqual(
    allZero.subarray(off, off + RESIDENT_PHONE_SIZE),
    Buffer.alloc(RESIDENT_PHONE_SIZE, 0x00),
  );
  const zeroWorking = series1812Adapter.directory.decodeWorking({ [DATA1812_FILE]: allZero }, null);
  assert.equal(zeroWorking.residents[0]?.rawDevicePhone, undefined);
  assert.equal(extraBytes1812(allZero)[offKey], undefined);
  assert.equal(
    series1812Adapter.directory.checkRoundTrip({ [DATA1812_FILE]: allZero }, null).ok,
    true,
  );

  // Mixed bytes containing 0xFF (01 FF 02 ...), odd bytes, and all-0xFF are covered and stored in rawDevicePhone.
  const mixed = Buffer.from('01ff02ff03ff04ff05ff06ff07ff08ff09ff0aff', 'hex');
  const allFF = Buffer.alloc(RESIDENT_PHONE_SIZE, 0xff);
  for (const sample of [
    Buffer.from('0102030405060708090a0b0c0d0e0f1011121314', 'hex'),
    mixed,
    allFF,
  ]) {
    const base = makeSlotWithPhone(sample);
    const covered = coveredOffsets1812(base);
    for (let i = off; i < off + RESIDENT_PHONE_SIZE; i++) {
      assert.equal(covered[i], 1);
    }
    const extra = extraBytes1812(base);
    assert.equal(extra[offKey], undefined);

    // User edits leave device-only phone bytes untouched.
    const edited = applyResidentEdit1812(base, { slotIndex: 50, name: 'Gate Fob 2' });
    assert.deepEqual(edited.subarray(off, off + RESIDENT_PHONE_SIZE), sample);

    const working = series1812Adapter.directory.decodeWorking({ [DATA1812_FILE]: base }, null);
    assert.equal(working.residents[0]?.rawDevicePhone, sample.toString('hex'));

    const built = must(
      series1812Adapter.directory.buildFiles({ [DATA1812_FILE]: base }, null, working)[
        DATA1812_FILE
      ],
    );
    assert.deepEqual(built.subarray(off, off + RESIDENT_PHONE_SIZE), sample);

    const rebuilt = must(
      series1812Adapter.directory.buildFiles({ [DATA1812_FILE]: blankData1812() }, null, working)[
        DATA1812_FILE
      ],
    );
    assert.deepEqual(rebuilt.subarray(off, off + RESIDENT_PHONE_SIZE), sample);

    const rt = series1812Adapter.directory.checkRoundTrip({ [DATA1812_FILE]: base }, null);
    assert.equal(rt.ok, true, JSON.stringify(rt.problems));
  }

  // Deleting a device-only slot with odd phone bytes leaves all 0xFF and nothing in extra.
  const baseWithOdd = makeSlotWithPhone(mixed);
  const deletedWorking = series1812Adapter.directory.decodeWorking(
    { [DATA1812_FILE]: baseWithOdd },
    null,
  );
  deletedWorking.residents = [];
  const afterDelete = must(
    series1812Adapter.directory.buildFiles({ [DATA1812_FILE]: baseWithOdd }, null, deletedWorking)[
      DATA1812_FILE
    ],
  );
  assert.deepEqual(
    afterDelete.subarray(off, off + RESIDENT_PHONE_SIZE),
    Buffer.alloc(RESIDENT_PHONE_SIZE, 0xff),
  );
  assert.equal(extraBytes1812(afterDelete)[offKey], undefined);
  assert.equal(
    series1812Adapter.directory.checkRoundTrip({ [DATA1812_FILE]: afterDelete }, null).ok,
    true,
  );
});
