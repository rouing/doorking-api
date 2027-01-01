// Run with: node --test test/board-files.test.ts
import test from 'node:test';
import assert from 'node:assert';
import * as dk from '../index.ts';
import { verifyCloudSend } from '../src/cloud-codec.ts';
import { must } from './helpers/assert.ts';

// names.bin -> { key: value }.
const gateSettingsJson = (buf: Buffer): Record<string, string> =>
  Object.fromEntries(dk.decodeGateSettings(buf).map((setting) => [setting.key, setting.value]));

const DIRECTORY_OFFSET = 0xf80;
const ENTRY_SIZE = 20;

// Builds a names.bin with the given directory entries ({ code, name, flag }).
// A trailing non-matching entry stops the parser, mirroring a real board image.
function namesBinWith(entries: Array<{ code: string; name: string; flag: number }>) {
  const buf = Buffer.alloc(64000);
  entries.forEach((e, i) => {
    const o = DIRECTORY_OFFSET + i * ENTRY_SIZE;
    buf.write((e.name || '').padEnd(15).slice(0, 15), o, 'latin1');
    buf[o + 15] = e.flag;
    buf.write(` ${e.code}`, o + 16, 'latin1'); // " ddd"
  });
  return buf;
}

test('namesResidentCounts: vendor = flag & 1, residents = the rest', () => {
  const buf = namesBinWith([
    { code: '000', name: '', flag: 0x00 }, // resident, blank name
    { code: '002', name: 'Resident A', flag: 0x20 }, // resident, named
    { code: '010', name: 'Resident B', flag: 0x20 }, // resident, named
    { code: '901', name: 'Vendor', flag: 0x01 }, // vendor
  ]);
  assert.deepStrictEqual(dk.namesResidentCounts(buf, 255), [3, 1]);
});

test('namesResidentCounts: vendor bit is isolated, not an equality on the whole byte', () => {
  // A vendor that also carries the 0x20 ("named/active") bit must still count as a vendor.
  const buf = namesBinWith([
    { code: '005', name: 'Resident', flag: 0x20 },
    { code: '906', name: 'Vendor', flag: 0x21 }, // 0x20 | 0x01
  ]);
  assert.deepStrictEqual(dk.namesResidentCounts(buf, 255), [1, 1]);
});

test('namesResidentCounts: residents + vendors equals the occupied directory size', () => {
  const entries = [];
  for (let i = 0; i < 20; i++)
    entries.push({ code: String(i).padStart(3, '0'), name: `R${i}`, flag: 0x20 });
  for (let i = 0; i < 5; i++) entries.push({ code: String(900 + i), name: `V${i}`, flag: 0x01 });
  const [residents, vendors] = dk.namesResidentCounts(namesBinWith(entries), 255);
  assert.strictEqual(residents, 20);
  assert.strictEqual(vendors, 5);
  assert.strictEqual(residents + vendors, entries.length);
});

const HOLDOPEN_OFFSET = 0x6f;
// One hold-open record: hour byte 0x80|PM|bcdHour, bcd minute, and day bits (bit7=Sun .. bit1=Sat).
function holdOpenRow(
  beginHour: number,
  beginPm: boolean,
  endHour: number,
  endPm: boolean,
  dayIdxs: number[],
) {
  const hr = (h: number, pm: boolean) =>
    0x80 | (pm ? 0x20 : 0) | ((Math.floor(h / 10) << 4) | (h % 10));
  let flags = 0;
  for (const d of dayIdxs) flags |= 1 << (7 - d);
  return [hr(beginHour, beginPm), 0, hr(endHour, endPm), 0, flags];
}

// Settings decoded from names.bin (decodeGateSettings): security time zones (real L5 TZ1 sample bytes), facility codes,
// elevator relays and hold-open rows.
test('gate settings decode security, facility, elevator and hold-open bytes', () => {
  const buf = Buffer.alloc(64000, 0xff);
  // L5 TZ1: 10AM-4PM, Mon/Wed/Fri, relays 1+18, floors 1+8.
  [
    0x90, 0x00, 0xa4, 0x00, 0x54, 0x80, 0x00, 0x40, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x81,
  ].forEach((b, k) => {
    buf[0x303 + k] = b;
  });
  buf[0x1e] = 0;
  buf[0x1f] = 123;
  buf[0x32] = 0x00; // facility code 1 = 123, enabled
  buf[0xc6] = 0x15;
  buf[0x97] = 120; // elevator relay 1 -> elevators 1,3,5 for 120 s
  holdOpenRow(11, false, 1, true, [1]).forEach((b, k) => {
    buf[HOLDOPEN_OFFSET + k] = b;
  }); // row 1: 11AM-1PM, Monday
  const v = Object.fromEntries(dk.decodeGateSettings(buf).map((f) => [f.key, f.value]));
  assert.deepStrictEqual(
    [v.sec5tz1Begin, v.sec5tz1End, v.sec5tz1Days, v.sec5tz1Relays, v.sec5tz1Floors],
    ['10:00', '16:00', '0101010', '0100000000000000001', '1,8'],
  );
  assert.deepStrictEqual([v.sec7tz1Days, v.sec7tz1Floors], ['', '']); // an untouched (0xFF) record reads as empty
  assert.deepStrictEqual([v.facilityEnabled, v.facilityCode1, v.facilityCode2], ['Yes', '123', '']);
  assert.deepStrictEqual([v.elevator1Elevators, v.elevator1Time], ['10101000', '120']);
  assert.deepStrictEqual(
    [v.holdOpen1Begin, v.holdOpen1End, v.holdOpen1Days],
    ['11:00', '13:00', '0100000'],
  );
});

test('gate settings: hold-open relay fields encode one byte per relay, bit per row', () => {
  const buf = Buffer.alloc(64000, 0);
  const { buffer: out } = dk.applyGateSettings(buf, {
    holdOpenRelay0: '10000001',
    holdOpenRelay2: '01000000',
  });
  assert.strictEqual(out[0x5c], 0x81);
  assert.strictEqual(out[0x5e], 0x02);
  const s = gateSettingsJson(out);
  assert.strictEqual(s.holdOpenRelay0, '10000001');
  assert.strictEqual(s.holdOpenRelay1, '00000000');
});

// Anti-Pass Back (names.bin block 20). Expected bytes are the ones DoorKing32 wrote in the one-change diffs.
const apbBytes = (buf: Buffer) => buf.subarray(0xa04, 0xa41).toString('hex');

test('Anti-Pass Back: an all-0xFF block 20 reads as unset', () => {
  const s = gateSettingsJson(Buffer.alloc(64000, 0xff));
  assert.deepStrictEqual(
    [
      s.apbMode,
      s.apbRelaysIn,
      s.apbRelaysOut,
      s.apbCounterEvery,
      s.apbCounterReset,
      s.apbResyncAll,
      s.apbResyncList,
      s.apbScheduleEnabled,
      s.apbScheduleDays,
      s.apbScheduleTime,
    ],
    ['Off', '', '', 'Off', '', 'No', '', 'No', '0000000', ''],
  );
});

test('Anti-Pass Back: settings encode to the bytes DoorKing32 writes', () => {
  const base = Buffer.alloc(64000, 0xff);
  const { buffer, map } = dk.applyGateSettings(base, {
    apbMode: 'Trap',
    apbRelaysIn: '18,0,5',
    apbRelaysOut: '2',
    apbCounterEvery: '30 Mins',
    apbCounterReset: '123',
    apbResyncList: '11111,,,,55555',
    apbScheduleEnabled: 'Yes',
    apbScheduleDays: '1100011',
    apbScheduleTime: '23:45',
  });
  const b = (o: number) => buffer[o];
  assert.strictEqual(b(0xa04), 0x03);
  assert.strictEqual(buffer.subarray(0xa05, 0xa0f).toString('hex'), '000512ffffffffffffff');
  assert.strictEqual(buffer.subarray(0xa0f, 0xa19).toString('hex'), '02ffffffffffffffffff');
  assert.strictEqual(b(0xa19), 0x02);
  assert.strictEqual(buffer.subarray(0xa29, 0xa2b).toString('hex'), '007b');
  assert.strictEqual(b(0xa2b), 0xff);
  assert.strictEqual(buffer.subarray(0xa2c, 0xa37).toString('hex'), '002b67000000000000d903');
  assert.strictEqual(b(0xa37), 0x00);
  // Sun..Sat: Sun (01), Mon (02), Fri (06), Sat (07) ticked.
  assert.strictEqual(buffer.subarray(0xa38, 0xa3f).toString('hex'), '0102ffffff0607');
  assert.strictEqual(buffer.subarray(0xa3f, 0xa41).toString('hex'), 'b145');
  assert.ok(
    buffer.subarray(0xa1a, 0xa29).every((x) => x === 0xff),
    'unmapped bytes untouched',
  );
  assert.deepStrictEqual(
    [...map].flatMap((v, i) => (v ? [i] : [])),
    [20],
  );
  // Round trip.
  const s = gateSettingsJson(buffer);
  assert.strictEqual(s.apbRelaysIn, '0,5,18');
  assert.strictEqual(s.apbResyncList, '11111,,,,55555');
  assert.strictEqual(s.apbScheduleDays, '1100011');
  assert.strictEqual(s.apbScheduleTime, '23:45');
});

test('Anti-Pass Back: observed values for mode, re-sync all, days and time', () => {
  const base = Buffer.alloc(64000, 0xff);
  const one = (changes: Record<string, string>) => dk.applyGateSettings(base, changes).buffer;
  assert.deepStrictEqual(
    ['Passive', 'Active', 'Trap'].map((m) => one({ apbMode: m })[0xa04]),
    [1, 2, 3],
  );
  assert.deepStrictEqual(
    ['15 Mins', 'Hour'].map((m) => one({ apbCounterEvery: m })[0xa19]),
    [1, 3],
  );
  assert.strictEqual(one({ apbResyncAll: 'Yes' })[0xa2b], 0x00);
  assert.strictEqual(
    one({ apbScheduleTime: '02:00' }).subarray(0xa3f, 0xa41).toString('hex'),
    '8200',
  );
  assert.strictEqual(
    one({ apbScheduleTime: '14:30' }).subarray(0xa3f, 0xa41).toString('hex'),
    'a230',
  );
  // Sun..Sat asymmetric check: Sun = 01 at 0xA38, Mon = 02 at 0xA39, Wed = 04 at 0xA3B, Sat = 07 at 0xA3E.
  assert.strictEqual(
    one({ apbScheduleDays: '1000000' }).subarray(0xa38, 0xa3f).toString('hex'),
    '01ffffffffffff',
  );
  assert.strictEqual(
    one({ apbScheduleDays: '0100000' }).subarray(0xa38, 0xa3f).toString('hex'),
    'ff02ffffffffff',
  );
  assert.strictEqual(one({ apbScheduleDays: '0001000' })[0xa3b], 0x04);
  assert.strictEqual(
    one({ apbScheduleDays: '0000001' }).subarray(0xa38, 0xa3f).toString('hex'),
    'ffffffffffff07',
  );
  assert.strictEqual(
    gateSettingsJson(one({ apbScheduleDays: '1000000' })).apbScheduleDays,
    '1000000',
  );
  assert.strictEqual(
    gateSettingsJson(one({ apbScheduleDays: '0000001' })).apbScheduleDays,
    '0000001',
  );
});

test('Anti-Pass Back: scheduled re-sync days that are neither 0xFF nor day + 1 read raw and are written back as pulled', () => {
  const base = Buffer.alloc(64000, 0xff);
  base.set([0x01, 0x05, 0xff, 0x00, 0xff, 0x06, 0x07], 0xa38);
  const value = gateSettingsJson(base).apbScheduleDays;
  assert.strictEqual(value, '? (0105ff00ff0607)');
  // The raw form encodes to the same bytes, so an edit of another setting leaves them as they are. As an edit it is
  // refused, so a restore shows the encoding.
  assert.strictEqual(
    dk
      .applyGateSettings(Buffer.alloc(64000, 0xff), { apbScheduleDays: value }, { restore: true })
      .buffer.subarray(0xa38, 0xa3f)
      .toString('hex'),
    '0105ff00ff0607',
  );
  assert.ok(dk.applyGateSettings(base, { apbScheduleDays: value }).buffer.equals(base));
  // A day value replaces the raw bytes.
  assert.strictEqual(
    dk
      .applyGateSettings(base, { apbScheduleDays: '1000001' })
      .buffer.subarray(0xa38, 0xa3f)
      .toString('hex'),
    '01ffffffffff07',
  );
  const gate = phase0Gate();
  base.copy(gate.names, 0xa38, 0xa38, 0xa3f);
  assert.ok(dk.checkRoundTrip(gate).ok, 'the round-trip check passes');
  assert.ok(dk.checkRebuild(gate, MASTER).ok, 'and the rebuild check');
});

test('Anti-Pass Back: a changed scheduled re-sync days value must be 7 characters of 0 and 1; a stored raw value sent back is kept', () => {
  // Stored days 0100000, so each value below encodes to other bytes and is an edit.
  const base = Buffer.alloc(64000, 0xff);
  base[0xa39] = 0x02;
  for (const value of ['garbage', '101', '1234567', '1010101extra', '? (deadbeefcafeba)']) {
    refused(
      base,
      { apbScheduleDays: value },
      /^Scheduled Re-Sync All days: 7 characters of 0 and 1, Sun to Sat$/,
    );
  }
  const raw = Buffer.from(base);
  raw.set([0x01, 0x05, 0xff, 0x00, 0xff, 0x06, 0x07], 0xa38);
  const { buffer, changed } = dk.applyGateSettings(raw, {
    apbScheduleDays: '? (0105ff00ff0607)',
    apbScheduleTime: '02:00',
  });
  assert.strictEqual(buffer.subarray(0xa38, 0xa3f).toString('hex'), '0105ff00ff0607');
  assert.deepStrictEqual(
    changed.map((change) => change.key),
    ['apbScheduleTime'],
  );
});

test('namesLayout: detects 10-AC-over-IP names.bin (64,000 B, dir @ 0xF80, area codes @ 0x44)', () => {
  const buf = Buffer.alloc(64000, 0xff);
  buf[0x44] = 0xf2;
  buf[0x45] = 0x14; // area code "214" in 10-AC table; 0xA41..0xC3E remains 0xFF
  buf.write('DOE, JOHN      ', 0xf80, 'latin1');
  buf[0xf80 + 15] = 0x20;
  buf.write(' 001', 0xf80 + 16, 'latin1');
  const layout = dk.namesLayout(buf, null);
  assert.deepStrictEqual(layout, {
    areaCodeMode: 10,
    areaCodeOffset: 0x44,
    areaCodeSlots: 10,
    directoryOffset: 0xf80,
  });
  const parsed = dk.parseNamesBin(buf, null);
  assert.strictEqual(parsed.areaCodeMode, 10);
  assert.deepStrictEqual(parsed.areaCodes, ['214']);
  assert.strictEqual(must(parsed.directory[0]).directoryCode, '001');
});

// A names.bin with one directory entry at `dirAt` (` 001`), every other byte 0xFF.
function namesImage(length: number, dirAt: number): Buffer {
  const buf = Buffer.alloc(length, 0xff);
  buf.write('DOE, JOHN      ', dirAt, 'latin1');
  buf[dirAt + 15] = 0x20;
  buf.write(' 001', dirAt + 16, 'latin1');
  return buf;
}
const LAYOUT_255 = {
  areaCodeMode: 255,
  areaCodeOffset: 0xa41,
  areaCodeSlots: 255,
  directoryOffset: 0xf80,
};
const LAYOUT_10 = {
  areaCodeMode: 10,
  areaCodeOffset: 0x44,
  areaCodeSlots: 10,
  directoryOffset: 0xc00,
};
const LAYOUT_10_IP = {
  areaCodeMode: 10,
  areaCodeOffset: 0x44,
  areaCodeSlots: 10,
  directoryOffset: 0xf80,
};

test('namesLayout: a given mode is not detected; a 10-mode image with both tables blank reads its phone records as BCD', () => {
  const names = namesImage(64000, 0xf80); // both area-code tables blank: the bytes are the same in both modes
  assert.deepStrictEqual(dk.namesLayout(names, null), LAYOUT_255, 'detection falls back to 255');
  assert.deepStrictEqual(dk.namesLayout(names, 10), LAYOUT_10_IP);
  assert.deepStrictEqual(dk.namesLayout(names, 255), LAYOUT_255);
  const phone = Buffer.alloc(30080, 0xff);
  Buffer.from([0xf0, 0x01, 0xf5, 0x55, 0x01, 0x23, 0xff, 0xff, 0x01, 0xff]).copy(phone, 0); // 10 mode: no area code, 555-0123
  const cards = Buffer.alloc(32000, 0xff);
  const [row] = dk.residentRows({ names, phone, cards, areaCodeMode: 10 }).rows;
  const r0 = must(row);
  assert.deepStrictEqual([r0.directoryCode, r0.areaCodeIndex, r0.phone], ['001', null, '555-0123']);
  assert.notStrictEqual(
    must(dk.residentRows({ names, phone, cards, areaCodeMode: null }).rows[0]).phone,
    '555-0123',
    'detected as 255 it reads otherwise',
  );
  // A 255 table with a code is still read in the mode given.
  const with255 = Buffer.from(names);
  with255.set([0xf2, 0x14], 0xa41);
  assert.deepStrictEqual(dk.namesLayout(with255, 10), LAYOUT_10_IP);
});

test('namesLayout: in 10 mode the directory is at 0xC00 in a 63,104-byte image, and in a 64,000-byte one only when it starts there', () => {
  assert.deepStrictEqual(dk.namesLayout(namesImage(dk.NAMES_10_LENGTH, 0xc00), 10), LAYOUT_10);
  assert.deepStrictEqual(
    dk.namesLayout(Buffer.alloc(dk.NAMES_10_LENGTH, 0xff), 10),
    LAYOUT_10,
    'an empty 63,104-byte directory too',
  );
  assert.deepStrictEqual(dk.namesLayout(namesImage(64000, 0xc00), 10), LAYOUT_10);
  assert.strictEqual(
    must(dk.parseNamesBin(namesImage(64000, 0xc00), 10).directory[0]).entryOffset,
    0xc00,
  );
  assert.deepStrictEqual(dk.namesLayout(Buffer.alloc(64000, 0xff), 10), LAYOUT_10_IP);
});

test('namesLayout: a missing mode throws; null detects as before', () => {
  assert.throws(
    () => dk.namesLayout(Buffer.alloc(64000, 0xff), undefined as never),
    /area-code mode/,
  );
  assert.throws(
    () => dk.parseNamesBin(Buffer.alloc(64000, 0xff), undefined as never),
    /area-code mode/,
  );
  // 255 mode (S1), 10 over IP with a code in its table (S2), 10 non-IP (S3).
  const s1 = namesImage(64000, 0xf80);
  s1.set([0xf2, 0x14], 0xa41);
  const s2 = namesImage(64000, 0xf80);
  s2.set([0xf2, 0x14], 0x44);
  const s3 = namesImage(dk.NAMES_10_LENGTH, 0xc00);
  assert.deepStrictEqual(dk.namesLayout(s1, null), LAYOUT_255);
  assert.deepStrictEqual(dk.namesLayout(s2, null), LAYOUT_10_IP);
  assert.deepStrictEqual(dk.namesLayout(s3, null), LAYOUT_10);
  assert.deepStrictEqual(
    dk.namesLayout(namesImage(64000, 0xc00), null),
    LAYOUT_10,
    'a directory at 0xC00 is 10 mode',
  );
});

test('namesModeEvidence: what the image states by itself', () => {
  assert.strictEqual(
    dk.namesModeEvidence(Buffer.alloc(dk.NAMES_10_LENGTH, 0xff)),
    10,
    'by its length',
  );
  assert.strictEqual(
    dk.namesModeEvidence(namesImage(64000, 0xc00)),
    10,
    'by a directory at 0xC00 and none at 0xF80',
  );
  const s1 = namesImage(64000, 0xf80);
  s1.set([0xf2, 0x14], 0xa41);
  assert.strictEqual(dk.namesModeEvidence(s1), 255, 'by a code in the 255 table');
  const s2 = namesImage(64000, 0xf80);
  s2.set([0xf2, 0x14], 0x44);
  assert.strictEqual(dk.namesModeEvidence(s2), 10, 'by a code in the 10 table only');
  assert.strictEqual(
    dk.namesModeEvidence(namesImage(64000, 0xf80)),
    null,
    'both tables blank: nothing',
  );
  assert.strictEqual(
    dk.namesModeEvidence(new Uint8Array(namesImage(64000, 0xf80))),
    null,
    'a plain Uint8Array too',
  );
});

test('namesToWire / namesFromWire: a round trip gives back S1, S2 and S3, and the layout differs at most in the directory offset', () => {
  // S1: 255 mode, a code in the 255 table; S2: 10 mode at 64,000 bytes; S3: 10 mode at 63,104 bytes. Each with a byte
  // set in its last directory slot and its header, so a misplaced copy shows.
  const s1 = namesImage(64000, 0xf80);
  s1.set([0xf2, 0x14], 0xa41);
  const s2 = namesImage(64000, 0xf80);
  s2.set([0xf2, 0x14], 0x44);
  const s3 = namesImage(dk.NAMES_10_LENGTH, 0xc00);
  s3.set([0xf2, 0x14], 0x44);
  for (const [label, x, mode] of [
    ['S1', s1, 255],
    ['S2', s2, 10],
    ['S3', s3, 10],
  ] as const) {
    x[x.length - 1] = 0x42;
    x[0x10] = 0x5a;
    const wire = dk.namesToWire(x);
    assert.strictEqual(wire.length, 64000, label);
    assert.ok(dk.namesFromWire(wire, x.length as 63104 | 64000).equals(x), `${label}: round trip`);
    const { directoryOffset: _a, ...before } = dk.namesLayout(x, mode);
    const { directoryOffset: _b, ...after } = dk.namesLayout(wire, mode);
    assert.deepStrictEqual(after, before, `${label}: layout`);
    assert.notStrictEqual(wire, x, `${label}: a copy`);
  }
  const s3Wire = dk.namesToWire(s3);
  assert.ok(s3Wire.subarray(0, 0xc00).equals(s3.subarray(0, 0xc00)));
  assert.ok(
    s3Wire
      .subarray(dk.NAMES_PAD_OFFSET, dk.NAMES_PAD_OFFSET + dk.NAMES_PAD_LENGTH)
      .every((b) => b === 0xff),
  );
  assert.ok(s3Wire.subarray(0xf80).equals(s3.subarray(0xc00)));
  assert.strictEqual(must(dk.parseNamesBin(s3Wire, 10).directory[0]).entryOffset, 0xf80);
  assert.deepStrictEqual(
    [dk.NAMES_PAD_OFFSET, dk.NAMES_PAD_LENGTH],
    [dk.NAMES_LAYOUTS[10].directoryOffset, dk.FULLHTTP_NAMES_LEN - dk.NAMES_10_LENGTH],
  );
  assert.throws(() => dk.namesToWire(Buffer.alloc(63999)), /got 63999/);
  assert.throws(() => dk.namesFromWire(Buffer.alloc(dk.NAMES_10_LENGTH), 63104), /got 63104/);
});

test('namesFromWire: a wire image whose pad range holds a byte other than 0xFF is never shortened', () => {
  for (const at of [dk.NAMES_PAD_OFFSET, 0xd00, dk.NAMES_PAD_OFFSET + dk.NAMES_PAD_LENGTH - 1]) {
    const wire = namesImage(64000, 0xf80);
    wire[at] = 0;
    const out = dk.namesFromWire(wire, 63104);
    assert.strictEqual(out.length, 64000, `0x${at.toString(16)}`);
    assert.ok(out.equals(wire));
  }
  const blank = namesImage(64000, 0xf80);
  assert.strictEqual(dk.namesFromWire(blank, 63104).length, dk.NAMES_10_LENGTH);
  assert.strictEqual(dk.namesFromWire(blank, 64000).length, 64000);
});

test('readDownloadStamps: the two u32le stamps at 0x15 and 0x19', () => {
  const names = Buffer.alloc(64000, 0xff);
  names.writeUInt32LE(1700000100, 0x15);
  names.writeUInt32LE(0x01020304, 0x19);
  assert.deepStrictEqual(dk.readDownloadStamps(names), { stamp1: 1700000100, stamp2: 0x01020304 });
  assert.deepStrictEqual(dk.readDownloadStamps(new Uint8Array(names.subarray(0, 0x20))), {
    stamp1: 1700000100,
    stamp2: 0x01020304,
  });
  assert.deepStrictEqual(dk.readDownloadStamps(Buffer.alloc(64000, 0xff)), {
    stamp1: 0xffffffff,
    stamp2: 0xffffffff,
  });
});

test('Anti-Pass Back: clearing returns block 20 settings to 0xFF; bad values are rejected', () => {
  const set = dk.applyGateSettings(Buffer.alloc(64000, 0xff), {
    apbMode: 'Active',
    apbRelaysIn: '1',
    apbCounterEvery: 'Hour',
    apbCounterReset: '5',
    apbResyncList: ',,,,',
    apbScheduleEnabled: 'Yes',
    apbScheduleDays: '1111111',
    apbScheduleTime: '01:00',
  }).buffer;
  assert.notStrictEqual(apbBytes(set), 'ff'.repeat(0x3d));
  const cleared = dk.applyGateSettings(set, {
    apbMode: 'Off',
    apbRelaysIn: '',
    apbRelaysOut: '',
    apbCounterEvery: 'Off',
    apbCounterReset: '',
    apbResyncAll: 'No',
    apbResyncList: '',
    apbScheduleEnabled: 'No',
    apbScheduleDays: '0000000',
    apbScheduleTime: '',
  }).buffer;
  assert.strictEqual(apbBytes(cleared), 'ff'.repeat(0x3d));
  const bad = (changes: Record<string, string>, re: RegExp) =>
    assert.throws(() => dk.applyGateSettings(Buffer.alloc(64000, 0xff), changes), re);
  bad({ apbRelaysIn: '0,1,2,3,4,5,6,7,8,9,10' }, /up to 10 relays/);
  bad({ apbRelaysOut: '19' }, /relays 0-18/);
  bad({ apbMode: 'On' }, /one of Off, Passive, Active, Trap/);
  bad({ apbResyncList: '1,2' }, /5 comma-separated/);
  bad({ apbResyncList: '0,,,,' }, /numbers 1-65535/);
});

test('Outside line digit at 0x1D: 9 -> 09, 0 -> 00, blank -> FF (matches DoorKing32)', () => {
  const base = Buffer.alloc(64000, 0xff);
  const one = (v: string) => dk.applyGateSettings(base, { outsideLineDigit: v });
  assert.strictEqual(one('9').buffer[0x1d], 0x09);
  assert.strictEqual(one('0').buffer[0x1d], 0x00);
  assert.strictEqual(
    dk.applyGateSettings(one('9').buffer, { outsideLineDigit: '' }).buffer[0x1d],
    0xff,
  );
  assert.deepStrictEqual(one('9').bytes, [{ offset: 0x1d, from: 0xff, to: 0x09 }]);
  assert.strictEqual(gateSettingsJson(one('0').buffer).outsideLineDigit, '0');
  assert.throws(() => one('12'), /a digit 0-9/);
  assert.throws(() => one('*'), /a digit 0-9/);
});

test('Read-only System fields from the decompiled DoorKing32: dial type, multiple systems, memory, chips, download stamps', () => {
  const names = Buffer.alloc(64000, 0xff);
  const get = () => gateSettingsJson(names);
  const keys = [
    'dialType',
    'multipleSystems',
    'systemMemory',
    'memoryChips',
    'downloadStamp1',
    'downloadStamp2',
  ];
  assert.deepStrictEqual(
    keys.map((k) => get()[k]),
    ['', '', '', '', '', ''],
  ); // all 0xFF: nothing recorded
  names[0x0f] = 0x0a;
  names[0x06] = 0x01;
  names[0xfb] = 0x05;
  Buffer.from('00f9e0' + '0182b0', 'hex').copy(names, 0xbf); // memory 3000: 0xF80 + 3000 * 20, 0x10D80 + 3000 * 10
  Buffer.from('70bfec6a' + '75bfec6a', 'hex').copy(names, 0x15);
  assert.deepStrictEqual(
    keys.map((k) => get()[k]),
    ['Tone', 'Yes', '3000', 'Anti-pass back', '2026-11-05 17:40:00 UTC', '2026-11-05 17:40:05 UTC'],
  );
  names[0x0f] = 0x01;
  names[0x06] = 0x0a;
  names[0xfb] = 0x00;
  Buffer.from('005da0' + '013490', 'hex').copy(names, 0xbf); // memory 1000
  assert.deepStrictEqual(
    ['dialType', 'multipleSystems', 'systemMemory', 'memoryChips'].map((k) => get()[k]),
    ['Rotary', 'No', '1000', 'Standard'],
  );
  // Values that don't fit are shown raw rather than guessed.
  names[0x0f] = 0x07;
  names[0xfb] = 0x02;
  names[0xc4] = 0x91;
  assert.deepStrictEqual(
    ['dialType', 'memoryChips', 'systemMemory'].map((k) => get()[k]),
    ['? (0x7)', '? (0x2)', '? (005da0013491)'],
  );
  Buffer.from('00000000', 'hex').copy(names, 0x15);
  assert.strictEqual(get().downloadStamp1, '? (00000000)');
  for (const k of keys) assert.throws(() => dk.applyGateSettings(names, { [k]: '' }), /read-only/);
});

test('Talk time at 0x10 is seconds (minutes * 60 + seconds); facility codes are 0-255', () => {
  const base = Buffer.alloc(64000, 0xff);
  const one = (changes: Record<string, string>) => dk.applyGateSettings(base, changes).buffer;
  assert.strictEqual(one({ talkTime: '1:30' })[0x10], 90);
  assert.strictEqual(one({ talkTime: '45' })[0x10], 45);
  assert.strictEqual(gateSettingsJson(one({ talkTime: '0:45' })).talkTime, '0:45');
  assert.strictEqual(one({ talkTime: '' })[0x10], 0xff);
  assert.throws(() => one({ talkTime: '4:15' }), /0:00 to 4:14/);
  assert.throws(() => one({ talkTime: '1:75' }), /0:00 to 4:14/);
  assert.deepStrictEqual([...one({ facilityCode1: '124' }).subarray(0x1e, 0x20)], [0x00, 124]);
  assert.throws(() => one({ facilityCode1: '256' }), /facility code 0-255/);
});

test('Entry code ranges: relay 0 at 0xAC, relay 1 at 0xB0, relay 2 at 0xB4 (matches DoorKing32)', () => {
  const r = dk.applyGateSettings(Buffer.alloc(64000, 0xff), {
    relay0EntryCodeRangeFrom: '1234',
    relay0EntryCodeRangeTo: '5678',
    relay2EntryCodeRangeFrom: '6789',
    relay2EntryCodeRangeTo: '7890',
  }).buffer;
  assert.strictEqual(r.subarray(0xac, 0xb8).toString('hex'), '12345678ffffffff67897890');
  assert.strictEqual(gateSettingsJson(r).relay2EntryCodeRangeTo, '7890');
});

// A refusal of applyGateSettings: HTTP 400 with a message matching re.
const refused = (base: Buffer, changes: Record<string, string>, re: RegExp) =>
  assert.throws(
    () => dk.applyGateSettings(base, changes),
    (err: Error & { status?: number }) => err.status === 400 && re.test(err.message),
    JSON.stringify(changes),
  );

test('Entry code ranges: the six keys sit From then To per relay at 0xAC-0xB7; relay 1 "to" is also written at 0x013', () => {
  assert.deepStrictEqual(
    dk.GATE_SETTING_FIELDS.filter((f) => /^relay\dEntryCodeRange/.test(f.key)).map((f) => [
      f.key,
      f.offset,
      f.type.size,
    ]),
    [
      ['relay0EntryCodeRangeFrom', 0xac, 2],
      ['relay0EntryCodeRangeTo', 0xae, 2],
      ['relay1EntryCodeRangeFrom', 0xb0, 2],
      ['relay1EntryCodeRangeTo', 0xb2, 2],
      ['relay2EntryCodeRangeFrom', 0xb4, 2],
      ['relay2EntryCodeRangeTo', 0xb6, 2],
    ],
  );
  const r = dk.applyGateSettings(Buffer.alloc(64000, 0xff), {
    relay0EntryCodeRangeFrom: '0100',
    relay0EntryCodeRangeTo: '0199',
    relay1EntryCodeRangeFrom: '0200',
    relay1EntryCodeRangeTo: '0299',
    relay2EntryCodeRangeFrom: '0300',
    relay2EntryCodeRangeTo: '0399',
  });
  assert.strictEqual(r.buffer.subarray(0xac, 0xb8).toString('hex'), '010001990200029903000399');
  assert.strictEqual(r.buffer.subarray(0x13, 0x15).toString('hex'), '0299');
  assert.deepStrictEqual(
    r.bytes.map((b) => b.offset),
    [0x13, 0x14, ...Array.from({ length: 12 }, (_, i) => 0xac + i)],
  );
  const v = gateSettingsJson(r.buffer);
  assert.deepStrictEqual(
    [0, 1, 2].map((relay) => [
      v[`relay${relay}EntryCodeRangeFrom`],
      v[`relay${relay}EntryCodeRangeTo`],
    ]),
    [
      ['0100', '0199'],
      ['0200', '0299'],
      ['0300', '0399'],
    ],
  );
});

test('Entry code ranges: a changed range is cleared as a pair, or from <= to without overlapping another valid range', () => {
  const blank = Buffer.alloc(64000, 0xff);
  const apply = (base: Buffer, changes: Record<string, string>) =>
    dk.applyGateSettings(base, changes).buffer;
  const set = apply(blank, {
    relay0EntryCodeRangeFrom: '1000',
    relay0EntryCodeRangeTo: '1999',
    relay1EntryCodeRangeFrom: '2000',
    relay1EntryCodeRangeTo: '2999',
  });
  // Both ends cleared together.
  assert.strictEqual(
    apply(set, { relay0EntryCodeRangeFrom: '', relay0EntryCodeRangeTo: '' })
      .subarray(0xac, 0xb0)
      .toString('hex'),
    'ffffffff',
  );
  // Half-set, on a new range and on an existing one.
  refused(
    blank,
    { relay2EntryCodeRangeTo: '5000' },
    /^Relay 2 entry code range: set both from and to, or clear both$/,
  );
  refused(
    set,
    { relay0EntryCodeRangeFrom: '' },
    /^Relay 0 entry code range: set both from and to, or clear both$/,
  );
  // from > to; from = to is a range of one code.
  refused(
    set,
    { relay1EntryCodeRangeFrom: '3000' },
    /^Relay 1 entry code range: from \(3000\) is after to \(2999\)$/,
  );
  assert.strictEqual(
    gateSettingsJson(
      apply(set, { relay2EntryCodeRangeFrom: '3000', relay2EntryCodeRangeTo: '3000' }),
    ).relay2EntryCodeRangeTo,
    '3000',
  );
  // Overlap counts both ends; ranges that only touch end to end do not overlap.
  refused(
    set,
    { relay2EntryCodeRangeFrom: '2999', relay2EntryCodeRangeTo: '3500' },
    /^Relay 2 entry code range 2999-3500 overlaps relay 1's range 2000-2999$/,
  );
  refused(
    set,
    { relay2EntryCodeRangeFrom: '0500', relay2EntryCodeRangeTo: '1000' },
    /overlaps relay 0's range 1000-1999/,
  );
  refused(
    set,
    { relay2EntryCodeRangeFrom: '0000', relay2EntryCodeRangeTo: '9999' },
    /overlaps relay 0's range/,
  );
  refused(
    set,
    { relay1EntryCodeRangeFrom: '1500' },
    /^Relay 1 entry code range 1500-2999 overlaps relay 0's range 1000-1999$/,
  );
  refused(
    blank,
    {
      relay0EntryCodeRangeFrom: '1000',
      relay0EntryCodeRangeTo: '2000',
      relay1EntryCodeRangeFrom: '1500',
      relay1EntryCodeRangeTo: '2500',
    },
    /^Relay 0 entry code range 1000-2000 overlaps relay 1's range 1500-2500$/,
  );
  // A move that frees the codes another range takes in the same edit.
  assert.strictEqual(
    apply(set, {
      relay0EntryCodeRangeFrom: '3000',
      relay0EntryCodeRangeTo: '3999',
      relay2EntryCodeRangeFrom: '1000',
      relay2EntryCodeRangeTo: '1999',
    })
      .subarray(0xac, 0xb8)
      .toString('hex'),
    '30003999' + '20002999' + '10001999',
  );
});

test('Entry code ranges: an invalid range the edit leaves alone is tolerated and is no overlap partner', () => {
  const legacy = Buffer.alloc(64000, 0xff);
  legacy.set([0x99, 0x99], 0xae); // relay 0: "to" 9999 with "from" blank
  legacy.set([0x50, 0x00, 0x40, 0x00], 0xb0); // relay 1: 5000-4000
  const apply = (changes: Record<string, string>) => dk.applyGateSettings(legacy, changes).buffer;
  assert.strictEqual(apply({ talkTime: '30' })[0x10], 30);
  assert.strictEqual(
    apply({ relay2EntryCodeRangeFrom: '4000', relay2EntryCodeRangeTo: '9999' })
      .subarray(0xb4, 0xb8)
      .toString('hex'),
    '40009999',
  );
  // A value sent unchanged does not change the range, so the range is not checked.
  assert.ok(apply({ relay0EntryCodeRangeTo: '9999' }).equals(legacy));
  // Once the edit changes it, the range must be valid.
  refused(
    legacy,
    { relay1EntryCodeRangeTo: '4500' },
    /^Relay 1 entry code range: from \(5000\) is after to \(4500\)$/,
  );
  refused(
    legacy,
    { relay0EntryCodeRangeTo: '8000' },
    /^Relay 0 entry code range: set both from and to, or clear both$/,
  );
  // A "from" that is not a code (bad BCD) makes the pair half-set once its "to" changes.
  const garbled = Buffer.from(legacy);
  garbled.set([0xab, 0xcd], 0xac);
  assert.strictEqual(gateSettingsJson(garbled).relay0EntryCodeRangeFrom, '? (abcd)');
  refused(garbled, { relay0EntryCodeRangeTo: '8000' }, /set both from and to, or clear both/);
  // Two stored ranges that overlap each other do not block a third that overlaps neither.
  const overlapping = Buffer.alloc(64000, 0xff);
  overlapping.set([0x10, 0x00, 0x20, 0x00, 0x15, 0x00, 0x25, 0x00], 0xac); // relay 0: 1000-2000, relay 1: 1500-2500
  assert.strictEqual(
    dk.applyGateSettings(overlapping, {
      relay2EntryCodeRangeFrom: '3000',
      relay2EntryCodeRangeTo: '3999',
    }).changed.length,
    2,
  );
  refused(
    overlapping,
    { relay2EntryCodeRangeFrom: '2500', relay2EntryCodeRangeTo: '3999' },
    /overlaps relay 1's range 1500-2500/,
  );
});

test('Relay strike times at 0x11, 0x04, 0x05: an edit is 0-99 seconds; a stored byte above 99 still reads and rebuilds', () => {
  const base = Buffer.alloc(64000, 0xff);
  const r = dk.applyGateSettings(base, {
    relay0Time: '99',
    relay1Time: '0',
    relay2Time: '5',
  }).buffer;
  assert.deepStrictEqual([r[0x11], r[0x04], r[0x05]], [99, 0, 5]);
  const five = Buffer.from(base);
  for (const offset of [0x11, 0x04, 0x05]) five[offset] = 5;
  for (const key of ['relay0Time', 'relay1Time', 'relay2Time']) {
    for (const value of ['100', '255', '-1', '', '1.5'])
      refused(five, { [key]: value }, /^Relay \d strike time \(seconds\): a number 0-99$/);
  }
  const stored = Buffer.from(base);
  stored[0x11] = 200;
  const v = gateSettingsJson(stored);
  assert.deepStrictEqual([v.relay0Time, v.relay1Time, v.relay2Time], ['200', '255', '255']);
  assert.strictEqual(dk.applyGateSettings(stored, { talkTime: '30' }).buffer[0x11], 200);
  // A value sent back as stored is not an edit: 255 and 200 are kept beside a real change to another field.
  const resent = dk.applyGateSettings(stored, {
    relay0Time: '200',
    relay1Time: '255',
    relay2Time: '7',
  });
  assert.deepStrictEqual(
    [resent.buffer[0x11], resent.buffer[0x04], resent.buffer[0x05]],
    [200, 255, 7],
  );
  assert.deepStrictEqual(
    resent.changed.map((change) => change.key),
    ['relay2Time'],
  );
  const gate = phase0Gate();
  gate.names[0x11] = 200;
  assert.ok(
    dk.checkRoundTrip(gate).ok,
    'a pull with a strike time above 99 passes the round-trip check',
  );
  assert.ok(dk.checkRebuild(gate, MASTER).ok, 'and the rebuild check');
});

test('Relay strike times: an edit with leading zeros is read by its value', () => {
  const base = Buffer.alloc(64000, 0xff);
  const r = dk.applyGateSettings(base, {
    relay0Time: '005',
    relay1Time: '099',
    relay2Time: '07',
  }).buffer;
  assert.deepStrictEqual([r[0x11], r[0x04], r[0x05]], [5, 99, 7]);
  refused(base, { relay0Time: '100' }, /^Relay 0 strike time \(seconds\): a number 0-99$/);
  refused(base, { relay0Time: '0005' }, /^Relay 0 strike time \(seconds\): a number 0-99$/);
});

test('Security levels: 116 records of 16 bytes from 0x243; relays in 3 bytes (relay r = bit r + 5), floors in 8 bytes', () => {
  const begins = dk.GATE_SETTING_FIELDS.filter((f) => /^sec\d+tz\dBegin$/.test(f.key));
  const firstBegin = must(begins[0]);
  const lastBegin = must(begins.at(-1));
  assert.deepStrictEqual(
    [begins.length, firstBegin.key, firstBegin.offset, lastBegin.key, lastBegin.offset],
    [116, 'sec2tz1Begin', 0x243, 'sec30tz4Begin', 0x243 + 115 * 16],
  );
  const r = dk.applyGateSettings(Buffer.alloc(64000, 0xff), {
    sec2tz1Begin: '08:00',
    sec2tz1End: '17:30',
    sec2tz1Days: '0111110',
    sec2tz1Relays: `1${'0'.repeat(17)}1`,
    sec2tz1Floors: '1,9,64',
    sec30tz4Relays: '0010000000000000000',
  }).buffer;
  assert.strictEqual(
    r.subarray(0x243, 0x253).toString('hex'),
    '8800' + 'a530' + '7c' + '800020' + '8000000000000101',
  );
  assert.strictEqual(r.subarray(0x973 + 5, 0x973 + 8).toString('hex'), '000080');
  const v = gateSettingsJson(r);
  assert.deepStrictEqual(
    [
      v.sec2tz1Begin,
      v.sec2tz1End,
      v.sec2tz1Days,
      v.sec2tz1Relays,
      v.sec2tz1Floors,
      v.sec30tz4Relays,
    ],
    ['08:00', '17:30', '0111110', `1${'0'.repeat(17)}1`, '1,9,64', '0010000000000000000'],
  );
  // An unused record (all 0xFF) reads as no relays and no floors.
  assert.deepStrictEqual([v.sec3tz1Relays, v.sec3tz1Floors], ['0'.repeat(19), '']);
  assert.throws(() => dk.applyGateSettings(r, { sec2tz1Floors: '65' }), /floors 1-64/);
});

test('Day masks: one byte, Sunday at bit 7 to Saturday at bit 1; 0xFF is blank and 0x00 is no days', () => {
  const base = Buffer.alloc(64000, 0xff);
  const days = (value: string) => dk.applyGateSettings(base, { holdOpen1Days: value }).buffer[0x73];
  assert.deepStrictEqual(
    ['1000000', '0100000', '0000001', '1111111', '0000000', ''].map(days),
    [0x80, 0x40, 0x02, 0xfe, 0x00, 0xff],
  );
  const read = (byte: number) => {
    const b = Buffer.from(base);
    b[0x73] = byte;
    return gateSettingsJson(b).holdOpen1Days;
  };
  assert.deepStrictEqual([0x80, 0x02, 0x00, 0xff].map(read), ['1000000', '0000001', '0000000', '']);
});

test('Relay / Elevator table: relays 1 and 18 at 0x231 and 0x242; elevator e is bit e - 1', () => {
  const r = dk.applyGateSettings(Buffer.alloc(64000, 0), {
    relay1Elevators: '00000001',
    relay18Elevators: '11000000',
  });
  assert.deepStrictEqual(r.bytes, [
    { offset: 0x231, from: 0, to: 0x80 },
    { offset: 0x242, from: 0, to: 0x03 },
  ]);
  assert.deepStrictEqual(
    dk.GATE_SETTING_FIELDS.filter((f) => /^relay\d+Elevators$/.test(f.key)).map((f) => f.offset),
    [0xf7, ...Array.from({ length: 18 }, (_, i) => 0x231 + i)],
  );
});

test('System message: 27 characters padded to the 48-byte slot at 0x114; 28 are refused', () => {
  const message = 'A'.repeat(27);
  const r = dk.applyGateSettings(Buffer.alloc(64000, 0xff), { systemMessage: message }).buffer;
  assert.strictEqual(r.toString('latin1', 0x114, 0x114 + 48), message.padEnd(48));
  assert.strictEqual(r[0x114 + 48], 0xff);
  refused(
    Buffer.alloc(64000, 0xff),
    { systemMessage: 'A'.repeat(28) },
    /^System message: up to 27 printable characters$/,
  );
});

test('System message: stored 48-char message passes round-trip and survives unrelated save; edits allow clear or <=27', () => {
  const message48 = 'M'.repeat(48);
  const base = Buffer.alloc(64000, 0xff);
  for (const field of dk.GATE_SETTING_FIELDS) {
    if (/^sec\d+tz\d(Relays|Floors)$/.test(field.key)) {
      base.fill(0, field.offset, field.offset + field.type.size);
    }
  }
  base[0x40] = 3;
  for (const field of dk.GATE_SETTING_FIELDS) {
    if (field.type.maxLength) base.fill(0x20, field.offset, field.offset + field.type.size);
  }
  base.write(message48, 0x114, 'latin1');
  const phone = Buffer.alloc(30080, 0xff);
  const cards = Buffer.alloc(32000, 0xff);
  const rt = dk.checkRebuild({ names: base, phone, cards, areaCodeMode: 255 });
  assert.strictEqual(rt.ok, true, JSON.stringify(rt.problems));

  // Saving another field (even echoing the stored 48-char message) leaves bytes 0x114..0x143 unchanged.
  const otherSaved = dk.applyGateSettings(base, { talkTime: '60', systemMessage: message48 });
  assert.strictEqual(otherSaved.buffer.toString('latin1', 0x114, 0x114 + 48), message48);

  // Typing a new 28-char message over the stored 48-char message is still refused.
  refused(
    base,
    { systemMessage: 'B'.repeat(28) },
    /^System message: up to 27 printable characters$/,
  );

  // Shortening to 27 or clearing works.
  const shortened = dk.applyGateSettings(base, { systemMessage: 'S'.repeat(27) }).buffer;
  assert.strictEqual(shortened.toString('latin1', 0x114, 0x114 + 48), 'S'.repeat(27).padEnd(48));
  const cleared = dk.applyGateSettings(base, { systemMessage: '' }).buffer;
  assert.strictEqual(cleared.toString('latin1', 0x114, 0x114 + 48), ' '.repeat(48));
});

test('Relay / Elevator table: relay 0 at 0xF7, relays 1-18 at 0x230 + relay (matches DoorKing32)', () => {
  const r = dk.applyGateSettings(Buffer.alloc(64000, 0), {
    relay0Elevators: '10000000',
    relay2Elevators: '00100000',
    relay5Elevators: '10000000',
  });
  assert.deepStrictEqual(r.bytes, [
    { offset: 0xf7, from: 0, to: 0x01 },
    { offset: 0x232, from: 0, to: 0x04 },
    { offset: 0x235, from: 0, to: 0x01 },
  ]);
  const j = gateSettingsJson(r.buffer);
  assert.strictEqual(j.relay18Elevators, '00000000');
  assert.strictEqual(j.relay2Elevators, '00100000');
});

test('Holidays for Security Levels at 0xA03: on = 00, off = FF (matches DoorKing32)', () => {
  const on = dk.applyGateSettings(Buffer.alloc(64000, 0xff), { holidaysForSecurity: 'Yes' });
  assert.deepStrictEqual(on.bytes, [{ offset: 0xa03, from: 0xff, to: 0x00 }]);
  assert.strictEqual(gateSettingsJson(on.buffer).holidaysForSecurity, 'Yes');
});

test('Postal switch (0x41) and rotary dial 9 (0x42) are relay bitmasks, bit r = relay r (matches DoorKing32)', () => {
  const base = Buffer.alloc(64000, 0xff);
  base[0x41] = 0x02; // postal on relay 1 (DoorKing32 snapshot tracker4)
  base[0x42] = 0x02; // rotary dial 9 on relay 1
  assert.strictEqual(gateSettingsJson(base).relayPostalSwitch, '01000000');
  const r = dk.applyGateSettings(base, {
    relayPostalSwitch: '11000000',
    relayRotaryDial9: '11000000',
  });
  assert.deepStrictEqual(r.bytes, [
    { offset: 0x41, from: 0x02, to: 0x03 },
    { offset: 0x42, from: 0x02, to: 0x03 },
  ]);
});

test('decodeFileText: hex text is a file; a message from DKS Cloud is refused', () => {
  assert.deepStrictEqual([...dk.decodeFileText(' 0aFF\n')], [0x0a, 0xff]);
  assert.throws(
    () => dk.decodeFileText('Session not found'),
    /other than a file: Session not found/,
  );
  assert.throws(() => dk.decodeFileText('ABC'), /other than a file/); // odd length
});

// Phase 0 (CONNTYPESPLAN.MD): rcv_out framing, relay 1 range mirror, phone leading zeros, non-MemPLUS byte 8,
// Mass-Enable cards and board status events.

// rcv_out record: month 1, day 2, 08:00 am, the given type, 2-byte number (hex) and relay byte.
const rcvRec = (type: number, number: string, relay = 0x00, admit = true) =>
  Buffer.concat([
    Buffer.from([0x01, 0x02, 0x08 | (admit ? 0x40 : 0), 0x00, type]),
    Buffer.from(number, 'hex'),
    Buffer.from([relay, 0xff, 0xff]),
  ]);
const ringTrailer = (wrapped: boolean, next: number) =>
  Buffer.concat([
    Buffer.from([0x99, 0x99, wrapped ? 0x99 : 0x55]),
    Buffer.from((0xa0000 + next * 10).toString(16).padStart(6, '0'), 'hex'),
  ]);
const codes = (records: Array<{ code: string | null }>) => records.map((record) => record.code);

test('orderRcvOut: TMP.BIN unwrapped / wrapped ring, flat incremental records, empty buffer', () => {
  const ring = [rcvRec(0, '0101'), rcvRec(0, '0102'), rcvRec(0, '0103'), Buffer.alloc(10, 0xff)];
  const at = new Date('2026-03-01T00:00:00Z');
  // Not wrapped (byte 2 = 0x55): only the records before the next write index.
  assert.deepStrictEqual(
    codes(dk.orderRcvOut(Buffer.concat([...ring, ringTrailer(false, 3)]), at)),
    ['0101', '0102', '0103'],
  );
  // Wrapped (byte 2 = 0x99): oldest is at the next write index.
  const wrapped = [rcvRec(0, '0104'), rcvRec(0, '0102'), rcvRec(0, '0103')];
  assert.deepStrictEqual(
    codes(dk.orderRcvOut(Buffer.concat([...wrapped, ringTrailer(true, 1)]), at)),
    ['0102', '0103', '0104'],
  );
  // Byte 0 is always the 0x99 magic: it does not mean wrapped.
  assert.deepStrictEqual(
    codes(dk.orderRcvOut(Buffer.concat([...wrapped, ringTrailer(false, 1)]), at)),
    ['0104'],
  );
  // Incremental pull: N x 10 bytes, no trailer, board order kept, blank records dropped.
  assert.deepStrictEqual(codes(dk.orderRcvOut(Buffer.concat(ring), at)), ['0101', '0102', '0103']);
  // 6 trailing bytes without the 99 99 magic are not a trailer.
  assert.strictEqual(
    dk.orderRcvOut(Buffer.concat([...ring.slice(0, 3), Buffer.from('000000000000', 'hex')]), at)
      .length,
    3,
  );
  assert.deepStrictEqual(dk.orderRcvOut(Buffer.alloc(0), at), []);
  assert.deepStrictEqual([...dk.decodeFileText(' \n')], []);
});

test('orderRcvOut keeps record types 0x03 and 0x1F in ring order; the Series-30 codec marks them hidden for reads', () => {
  const at = new Date('2026-03-01T00:00:00Z');
  const types = (records: Array<{ codeType: number }>) => records.map((record) => record.codeType);
  // Unwrapped ring: the next write index (5) counts the 0x03 and 0x1F slots like any other.
  const unwrapped = [
    rcvRec(0, '0101'),
    rcvRec(0x03, '0102'),
    rcvRec(0x1f, '0102'),
    rcvRec(0, '0103'),
    rcvRec(0, '0104'),
    rcvRec(0, '0105'),
    Buffer.alloc(10, 0xff),
  ];
  assert.deepStrictEqual(
    types(dk.orderRcvOut(Buffer.concat([...unwrapped, ringTrailer(false, 5)]), at)),
    [0, 0x03, 0x1f, 0, 0],
  );
  // Wrapped ring: the oldest record is at the next write index (3), a 0x03 / 0x1F slot on each side of it.
  const wrapped = [
    rcvRec(0, '0105'),
    rcvRec(0x1f, '0106'),
    rcvRec(0, '0107'),
    rcvRec(0x03, '0101'),
    rcvRec(0, '0102'),
    rcvRec(0, '0103'),
  ];
  assert.deepStrictEqual(
    codes(dk.orderRcvOut(Buffer.concat([...wrapped, ringTrailer(true, 3)]), at)),
    ['0101', '0102', '0103', '0105', '0106', '0107'],
  );
  // The read filter (SQL LIKE on tx_history.raw) matches byte 4 only.
  const like = (pattern: string) =>
    new RegExp(`^${pattern.replace(/_/g, '.').replace(/%/g, '.*')}$`);
  const hidden = (raw: string) =>
    dk.series30Adapter.transactions.hiddenRawPatterns.some((pattern) => like(pattern).test(raw));
  const raws = dk
    .parseRcvOut(Buffer.concat([...wrapped, rcvRec(0x01, '1f03'), rcvRec(0x02, '031f', 0x1f)]))
    .map((record) => record.raw);
  assert.deepStrictEqual(raws.map(hidden), [false, true, false, true, false, false, false, false]);
  assert.deepStrictEqual(dk.series1812Adapter.transactions.hiddenRawPatterns, []);
});

test('BOARD_STATUS_EVENTS: the 35 board status texts', () => {
  assert.deepStrictEqual(
    Object.entries(dk.BOARD_STATUS_EVENTS).map(
      ([code, e]) => `${Number(code).toString(16)} ${e.text}`,
    ),
    [
      'ff80 Gate Close Edge Activated',
      'ff81 Gate Shut Down',
      'ff82 Gate Reset Pushed',
      'ffa0 Gate Shut Down',
      'ffa1 Gate Reset Pushed',
      'ffa2 Gate Beam on 5 Minutes',
      'ffa3 Gate Max Run Timer Expired',
      'ffe0 Gate Operated 100 Times',
      'ffe1 Gate Forced',
      'ffe2 Gate Obstruction',
      'ffe3 Gate Power On',
      'ffe4 Gate Key 1 on 5 Minutes',
      'ffe5 Gate Key 2 on 5 Minutes',
      'ffe6 Gate Reverse on 5 Minutes',
      'ffe7 Gate 14ft on 5 Minutes',
      'ffe8 Gate Input on 5 Minutes Released',
      'ffe9 Gate Stop on 5 Minutes',
      'ffea Gate Reverse Loop on 5 Minutes',
      'ffeb Gate Exit Loop on 5 Minutes',
      'ffec 1601 Up on 5 Minutes',
      'ffed 1601 Down on 5 Minutes',
      'ffee 1601 Up Loop on 5 Minutes',
      'ffef 1601 Down Loop on 5 Minutes',
      'fff0 1601 Power On',
      'fff1 1601 Input on 5 Minutes Released',
      'fff2 Pedestrian Gate Stuck Open',
      'fff3 Pedestrian Gate Closed',
      'fff4 1601 Obstruction',
      'fff5 Gate Open on 5 Minutes',
      'fff6 Gate Close on 5 Minutes',
      'fff7 Gate 1 Power Off',
      'fff8 1601 Power Off',
      'fffb Gate Open Beam on 5 Minutes',
      'fffc Gate Close Beam on 5 Minutes',
      'fffd Gate Open Edge Activated',
    ],
  );
});

test('decodeRcvEvent: board status events 0xFF80-0xFFFF have their DoorKing32 text, alarms flagged, no lookup', () => {
  const ev = (number: string) => dk.decodeRcvEvent({ raw: rcvRec(0x02, number).toString('hex') });
  assert.strictEqual(Object.keys(dk.BOARD_STATUS_EVENTS).length, 35);
  assert.deepStrictEqual(
    Object.entries(dk.BOARD_STATUS_EVENTS)
      .filter(([, e]) => e.alarm)
      .map(([code]) => Number(code).toString(16)),
    ['ff81', 'ffa0', 'ffe1', 'ffe2', 'fff2', 'fff4'],
  );
  const close = ev('ff80');
  assert.deepStrictEqual(
    [
      close.eventType,
      close.number,
      close.name,
      close.lookup,
      close.alarm,
      close.access,
      close.relay,
    ],
    ['Board Status', '65408', 'Gate Close Edge Activated', null, undefined, '', ''],
  );
  for (const [number, name] of [
    ['ff81', 'Gate Shut Down'],
    ['ffa0', 'Gate Shut Down'],
    ['ffe1', 'Gate Forced'],
    ['ffe2', 'Gate Obstruction'],
    ['fff2', 'Pedestrian Gate Stuck Open'],
    ['fff4', '1601 Obstruction'],
  ] as const) {
    assert.deepStrictEqual(
      [ev(number).name, ev(number).alarm, ev(number).lookup],
      [name, true, null],
      number,
    );
  }
  assert.deepStrictEqual(
    [ev('fffd').name, ev('fffd').alarm],
    ['Gate Open Edge Activated', undefined],
  );
  assert.deepStrictEqual(
    [ev('ff90').name, ev('ff90').eventType, ev('ff90').lookup],
    ['Board status 0xFF90', 'Board Status', null],
  );
  // A user card number stays a card lookup (what the access audit counts as unknown cards).
  assert.deepStrictEqual(
    [ev('ff7d').eventType, ev('ff7d').lookup, ev('ff7d').number],
    ['Cards', 'card', '65405'],
  );
  assert.deepStrictEqual(
    dk.decodeRcvRelayNumbers({ raw: rcvRec(0x02, 'ffe1').toString('hex') }),
    [],
  );
});

test("decodeRcvEvent: relay byte 7 is relay 0-2 or Tracker relays 3-18, with the gate's relay labels", () => {
  const relay = (flags: number, labels?: Record<string, string>) =>
    dk.decodeRcvEvent({ raw: rcvRec(0x02, '01fc', flags).toString('hex') }, labels).relay;
  assert.deepStrictEqual(
    [0x12, 0x00, 0x01, 0x02, 0x11].map((flags) => relay(flags)),
    ['Relay 0', 'Relay 1', 'Relay 2', 'Relay 3', 'Relay 18'],
  );
  const labels = { 0: 'Pool', 1: 'Main Gate', 2: 'Exit', 3: 'Garage', 18: 'Back Door' };
  assert.deepStrictEqual(
    [0x12, 0x00, 0x01, 0x02, 0x03, 0x11].map((flags) => relay(flags, labels)),
    ['Pool', 'Main Gate', 'Exit', 'Garage', 'Relay 4', 'Back Door'],
  );
  assert.deepStrictEqual(
    [0xfc, 0xfd, 0xfe, 0xff].map((flags) => relay(flags, labels)),
    ['Pool, Main Gate', 'Pool, Exit', 'Main Gate, Exit', 'Pool, Main Gate, Exit'],
  );
  assert.strictEqual(relay(0xfe), 'Relay 1, Relay 2');
  assert.strictEqual(relay(0x20), '');
});

test("readPhoneFields / writePhoneFields (255 area codes): leading zeros in byte 3's high nibble", () => {
  const cases: [string | null, string][] = [
    ['0123456', 'a1e240'],
    ['0001234', 'c004d2'],
    ['0000000', 'f00000'],
    ['0000009', 'f00009'],
    ['9999999', '98967f'],
    ['5551234', Number(5551234).toString(16).padStart(6, '0')],
    [null, 'ffffff'],
  ];
  for (const [phone, bytes] of cases) {
    const rec = Buffer.alloc(10, 0xff);
    dk.writePhoneFields(rec, 0, { areaCodeIndex: 2, phone }, 255);
    assert.strictEqual(rec.subarray(3, 6).toString('hex'), bytes, String(phone));
    assert.deepStrictEqual(
      dk.readPhoneFields(rec, 255),
      { areaCodeIndex: 2, phone },
      String(phone),
    );
  }
  // A number written without the leading-zero nibble reads as written (no padding added).
  assert.strictEqual(
    dk.readPhoneFields(Buffer.from('f1010201e240ffff01ff', 'hex')).phone,
    '123456',
  );
  // An empty number is blank.
  const rec = Buffer.alloc(10, 0);
  dk.writePhoneFields(rec, 0, { areaCodeIndex: null, phone: '' }, 255);
  assert.strictEqual(rec.subarray(2, 6).toString('hex'), 'ffffffff');
});

// A small gate for the round-trip checks: blank settings as on a real gate, two residents, a Mass-Enable card.
function phase0Gate({ memPlus = true } = {}) {
  const names = Buffer.alloc(64000, 0xff);
  for (const f of dk.GATE_SETTING_FIELDS) {
    if (f.type.maxLength) names.fill(0x20, f.offset, f.offset + f.type.size);
    if (/^sec\d+tz\d(Relays|Floors)$/.test(f.key)) names.fill(0, f.offset, f.offset + f.type.size);
  }
  for (const [from, to] of [
    [0x100, 0x114],
    [0x144, 0x145],
    [0x179, 0x18d],
  ])
    names.fill(0x20, from, to);
  names.set([1, 2, 3, 4], 0); // master code 1234
  names[0x40] = 3;
  names.set([0x99, 0x99], 0xb2); // relay 1 range "to" 9999, its 0x013 mirror blank (as pulled from real gates)
  if (!memPlus) names[0xfb] = 0x00;
  for (const [o, n, code] of [
    [0xf80, 'Lee, K', ' 101'],
    [0xf94, 'Smith, J', ' 102'],
  ] as [number, string, string][]) {
    names.write(n.padEnd(15, ' '), o, 15, 'latin1');
    names[o + 15] = 0x20;
    names.write(code, o + 16, 4, 'latin1');
  }
  const access = memPlus ? 0x21 : 0xff;
  const phone = Buffer.alloc(30080, 0xff);
  Buffer.from([0xf1, 0x01, 0xff, 0xff, 0xff, 0xff, 0x12, 0x34, access, 0xff]).copy(phone, 0);
  Buffer.from([0xf1, 0x02, 0xff, 0xff, 0xff, 0xff, 0x56, 0x78, access, 0xff]).copy(phone, 10);
  const cards = Buffer.alloc(32000, 0xff);
  Buffer.from([0x01, 0xfc, 0xf1, 0x01, 0x27, 0x10, 0xab, 0x05]).copy(cards, 0); // 00508 -> 101; 10000 Mass-Enable level 5
  return { names, phone, cards, areaCodeMode: 255 as const };
}
const MASTER = { masterCode: '1234' };
// What writeCacheFiles requires of an edit: decode + build from the base gives the edited files back.
const assertSaves = (base: dk.BoardBuffers, edited: dk.BoardBuffers) => {
  const built = dk.buildFiles(base, dk.decodeWorking(edited), MASTER);
  for (const n of ['names', 'phone', 'cards'] as const)
    assert.ok(built[n].equals(edited[n]), `${n}.bin round-trips`);
};

test('relay 1 entry code range "to" is mirrored to names.bin 0x013-0x014; pull checks still pass', () => {
  const base = phase0Gate();
  assert.ok(dk.checkRoundTrip(base).ok);
  assert.ok(dk.checkRebuild(base, MASTER).ok);
  const { buffer, changed } = dk.applyGateSettings(base.names, {
    relay1EntryCodeRangeFrom: '1000',
    relay1EntryCodeRangeTo: '5000',
  });
  assert.deepStrictEqual(
    [buffer.subarray(0xb2, 0xb4).toString('hex'), buffer.subarray(0x13, 0x15).toString('hex')],
    ['5000', '5000'],
  );
  assert.deepStrictEqual(
    changed.map((c) => c.key),
    ['relay1EntryCodeRangeFrom', 'relay1EntryCodeRangeTo'],
  );
  assert.strictEqual(dk.decodeGateSettings(buffer).filter((s) => s.offset === 0x13).length, 0); // read from 0x0B2 only
  const edited = { ...base, names: buffer };
  assertSaves(base, edited);
  assert.ok(
    dk.checkRoundTrip(edited).ok && dk.checkRebuild(edited, MASTER).ok,
    'a pull of the sent files checks',
  );
  // Cleared back to blank: both copies FF FF.
  const cleared = dk.applyGateSettings(buffer, {
    relay1EntryCodeRangeFrom: '',
    relay1EntryCodeRangeTo: '',
  }).buffer;
  assert.deepStrictEqual(
    [cleared.subarray(0xb2, 0xb4).toString('hex'), cleared.subarray(0x13, 0x15).toString('hex')],
    ['ffff', 'ffff'],
  );
  assertSaves(edited, { ...base, names: cleared });
  assertSaves(base, { ...base, names: cleared });
  // Unchanged value: the mirror is left as pulled.
  assert.strictEqual(
    dk
      .applyGateSettings(base.names, { relay1EntryCodeRangeTo: '9999' })
      .buffer.subarray(0x13, 0x15)
      .toString('hex'),
    'ffff',
  );
});

test('Y-4: relay 1 entry-code range mirror at 0x013-0x014 is derived, excluded from extra, and preserved unless setting changes', () => {
  const mirrorHex = (buf: Buffer) => buf.subarray(0x13, 0x15).toString('hex');
  const rangeToHex = (buf: Buffer) => buf.subarray(0xb2, 0xb4).toString('hex');
  const withRange = (mirror: [number, number]) => {
    const gate = phase0Gate();
    gate.names.set([0x10, 0x00], 0xb0);
    gate.names.set([0x50, 0x00], 0xb2);
    gate.names.set(mirror, 0x13);
    return gate;
  };
  const matching = withRange([0x50, 0x00]);
  const stale = withRange([0x12, 0x34]);
  const blank = withRange([0xff, 0xff]);

  // Decoder never puts 0x013-0x014 into extra for matching, stale, or FF FF mirrors.
  for (const [label, gate] of [
    ['matching', matching],
    ['stale', stale],
    ['FF FF', blank],
  ] as const) {
    const w = dk.decodeWorking(gate);
    assert.strictEqual(w.extra?.['013'], undefined, `${label} mirror must not appear in extra`);
    assert.strictEqual(dk.checkRoundTrip(gate).ok, true, `${label} passes checkRoundTrip`);
    assert.strictEqual(dk.checkRebuild(gate, MASTER).ok, true, `${label} passes checkRebuild`);
    assert.strictEqual(
      mirrorHex(dk.buildFromValues(w, MASTER).names),
      '5000',
      `${label} buildFromValues derives mirror from relay1EntryCodeRangeTo`,
    );
  }

  // Stale and FF FF mirrors survive unrelated edits unchanged via both applyGateSettings and buildFiles.
  for (const [label, gate, expectedMirror] of [
    ['stale', stale, '1234'],
    ['FF FF', blank, 'ffff'],
  ] as const) {
    const editedSettings = dk.applyGateSettings(gate.names, { talkTime: '90' }).buffer;
    assert.strictEqual(
      mirrorHex(editedSettings),
      expectedMirror,
      `${label} applyGateSettings unrelated edit`,
    );
    const working = dk.decodeWorking(gate);
    const built = dk.buildFiles(
      gate,
      { ...working, settings: { ...working.settings, talkTime: '90' } },
      MASTER,
    );
    assert.strictEqual(
      mirrorHex(built.names),
      expectedMirror,
      `${label} buildFiles unrelated edit`,
    );
    assert.strictEqual(
      dk.checkRoundTrip({ ...gate, names: editedSettings }).ok,
      true,
      `${label} unrelated edit passes checkRoundTrip`,
    );
  }

  // Changing and clearing relay 1's range via buildFiles alone (without changing extra) updates both 0x0B2 and 0x013.
  const staleWorking = dk.decodeWorking(stale);
  const changed = dk.buildFiles(
    stale,
    {
      ...staleWorking,
      settings: {
        ...staleWorking.settings,
        relay1EntryCodeRangeFrom: '2000',
        relay1EntryCodeRangeTo: '6000',
      },
    },
    MASTER,
  );
  assert.deepStrictEqual([rangeToHex(changed.names), mirrorHex(changed.names)], ['6000', '6000']);
  const cleared = dk.buildFiles(
    changed,
    {
      ...dk.decodeWorking(changed),
      settings: {
        ...dk.decodeWorking(changed).settings,
        relay1EntryCodeRangeFrom: '',
        relay1EntryCodeRangeTo: '',
      },
    },
    MASTER,
  );
  assert.deepStrictEqual([rangeToHex(cleared.names), mirrorHex(cleared.names)], ['ffff', 'ffff']);

  // Check-pull (verifyCloudSend) accepts a gate whose mirror differs while 0x0B2 matches.
  const adapter = dk.getFamilyAdapter('series30');
  const toFiles = (b: dk.BoardBuffers) => ({
    'names.bin': b.names,
    'phone.bin': b.phone,
    'cards.bin': b.cards,
  });
  for (const [label, pulled] of [
    ['stale', stale],
    ['FF FF', blank],
  ] as const) {
    const res = verifyCloudSend({
      pulledFiles: toFiles(pulled),
      frozenWorkingFiles: toFiles(matching),
      frozenWorkingMode: matching.areaCodeMode,
      decodeWorking: (files, mode) => adapter.directory.decodeWorking(files, mode),
      modeEvidence: (files) => adapter.directory.modeEvidence?.(files) ?? null,
      checkRoundTrip: (files, mode) => adapter.directory.checkRoundTrip(files, mode),
    });
    assert.strictEqual(res.ok, true, `${label} check-pull must accept differing mirror`);
  }
});

test('Z-7: property — sequences of up to 4 edits across the 3 relay ranges succeed from matching, stale, and FF FF mirrors and restore original bytes', () => {
  const applyAndCheckSave = (
    base: dk.BoardBuffers,
    current: dk.BoardBuffers,
    changes: Record<string, string>,
  ): dk.BoardBuffers => {
    const edited = dk.applyGateSettings(current.names, changes).buffer;
    if ('relay1EntryCodeRangeTo' in changes) {
      dk.syncRelay1RangeToMirror(edited, base.names);
    }
    const want: dk.BoardBuffers = { ...current, names: edited };
    const rebuilt = dk.buildFiles(base, dk.decodeWorking(want), MASTER);
    assert.strictEqual(
      rebuilt.names.equals(want.names),
      true,
      `names.bin mismatch for ${JSON.stringify(changes)}`,
    );
    assert.strictEqual(dk.checkRoundTrip(want).ok, true, 'round-trip must pass after edit');
    return want;
  };

  // Exhaustive length <= 4 over relay 1 actions (change A, change B, clear, back to original).
  const r1Actions: Array<[string, Record<string, string>]> = [
    ['orig', { relay1EntryCodeRangeFrom: '1000', relay1EntryCodeRangeTo: '5000' }],
    ['chgA', { relay1EntryCodeRangeFrom: '1000', relay1EntryCodeRangeTo: '4500' }],
    ['chgB', { relay1EntryCodeRangeFrom: '2000', relay1EntryCodeRangeTo: '6000' }],
    ['clear', { relay1EntryCodeRangeFrom: '', relay1EntryCodeRangeTo: '' }],
  ];
  // Additional mixed actions across relays 0, 1, and 2 (deterministic length-4 walks).
  const mixedActions: Array<[string, Record<string, string>]> = [
    ['r0Set', { relay0EntryCodeRangeFrom: '0100', relay0EntryCodeRangeTo: '0200' }],
    ['r0Clear', { relay0EntryCodeRangeFrom: '', relay0EntryCodeRangeTo: '' }],
    ['r1Chg', { relay1EntryCodeRangeFrom: '1000', relay1EntryCodeRangeTo: '4500' }],
    ['r1Orig', { relay1EntryCodeRangeFrom: '1000', relay1EntryCodeRangeTo: '5000' }],
    ['r1Clear', { relay1EntryCodeRangeFrom: '', relay1EntryCodeRangeTo: '' }],
    ['r2Set', { relay2EntryCodeRangeFrom: '7000', relay2EntryCodeRangeTo: '7999' }],
    ['r2Clear', { relay2EntryCodeRangeFrom: '', relay2EntryCodeRangeTo: '' }],
  ];
  let seed = 0x5eed1234;
  const nextRand = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed;
  };

  for (const [label, mirror] of [
    ['matching', [0x50, 0x00]],
    ['stale', [0x12, 0x34]],
    ['FF FF', [0xff, 0xff]],
  ] as const) {
    const base = phase0Gate();
    base.names.set([0x10, 0x00], 0xb0);
    base.names.set([0x50, 0x00], 0xb2);
    base.names.set(mirror, 0x13);

    const walk = (cur: dk.BoardBuffers, depth: number, trace: string[]): void => {
      if (depth === 4) return;
      for (const [name, changes] of r1Actions) {
        const next = applyAndCheckSave(base, cur, changes);
        const path = [...trace, name];
        if (name === 'orig') {
          assert.strictEqual(
            next.names.equals(base.names),
            true,
            `${label} ${path.join('->')} must restore original bytes`,
          );
        } else if (name === 'clear') {
          assert.strictEqual(
            next.names.subarray(0x13, 0x15).toString('hex'),
            'ffff',
            `${label} ${path.join('->')} must clear mirror`,
          );
        } else {
          assert.strictEqual(
            next.names.subarray(0x13, 0x15).toString('hex'),
            changes.relay1EntryCodeRangeTo,
            `${label} ${path.join('->')} must derive mirror`,
          );
        }
        walk(next, depth + 1, path);
      }
    };
    walk(base, 0, []);

    // Mixed 3-relay walks of length 4 returning all 3 ranges to their original values.
    for (let i = 0; i < 40; i++) {
      let cur: dk.BoardBuffers = base;
      for (let step = 0; step < 3; step++) {
        const pick = must(mixedActions[nextRand() % mixedActions.length]);
        cur = applyAndCheckSave(base, cur, pick[1]);
      }
      cur = applyAndCheckSave(base, cur, {
        relay0EntryCodeRangeFrom: '',
        relay0EntryCodeRangeTo: '',
        relay1EntryCodeRangeFrom: '1000',
        relay1EntryCodeRangeTo: '5000',
        relay2EntryCodeRangeFrom: '',
        relay2EntryCodeRangeTo: '',
      });
      assert.strictEqual(
        cur.names.equals(base.names),
        true,
        `${label} mixed walk #${i} must restore original bytes`,
      );
    }
  }
});

test('non-MemPLUS boards: phone byte 8 = 0xFF reads as security level 0 / elevator 0 and is kept on rebuilds', () => {
  const base = phase0Gate({ memPlus: false });
  assert.deepStrictEqual(
    dk.parsePhoneBin(base.phone).map((p) => [p.securityLevel, p.elevatorRef]),
    [
      [0, 0],
      [0, 0],
    ],
  );
  assert.ok(dk.checkRoundTrip(base).ok);
  assert.ok(dk.checkRebuild(base, MASTER).ok);
  const renamed = dk.applyResidentEdit(base, { directoryCode: '101', name: 'Lee, Kim' });
  assert.strictEqual(renamed.phone[8], 0xff);
  assertSaves(base, renamed);
  // Setting a security level starts from elevator reference 1, not 8.
  const level = dk.applyResidentEdit(base, { directoryCode: '101', securityLevel: 3 });
  assert.deepStrictEqual(
    [level.phone[8], must(dk.parsePhoneBin(level.phone)[0]).elevatorRef],
    [0x03, 1],
  );
  assertSaves(base, level);
  // Setting an elevator reference starts from security level 0, not 31.
  const elevator = dk.applyResidentEdit(base, { directoryCode: '101', elevatorRef: 4 });
  assert.deepStrictEqual(
    [elevator.phone[8], must(dk.parsePhoneBin(elevator.phone)[0]).securityLevel],
    [0x60, 0],
  );
  // Both back to 0 restores 0xFF.
  assert.strictEqual(
    dk.applyResidentEdit(level, { directoryCode: '101', securityLevel: 0, elevatorRef: 0 })
      .phone[8],
    0xff,
  );
  assert.throws(
    () => dk.applyResidentEdit(base, { directoryCode: '101', securityLevel: 2, elevatorRef: 0 }),
    /Elevator reference must be 1-8/,
  );
  // A new code on a non-MemPLUS board gets 0xFF too, and the result saves.
  const added = dk.addEntry(base, { directoryCode: '103', name: 'Park, A', phone: '0123456' });
  const record = must(dk.parsePhoneBin(added.phone).find((p) => p.directoryCode === '103'));
  assert.deepStrictEqual(
    [record.securityLevel, record.elevatorRef, record.phone],
    [0, 0, '012-3456'],
  );
  assert.strictEqual(added.phone[must(dk.findPhoneRecord(added.phone, '103')) + 8], 0xff);
  assertSaves(base, added);
  // A MemPLUS board's new code keeps 0x01.
  const memPlus = dk.addEntry(phase0Gate(), { directoryCode: '103', name: 'Park, A' });
  assert.strictEqual(memPlus.phone[must(dk.findPhoneRecord(memPlus.phone, '103')) + 8], 0x01);
});

test('MemPLUS boards: security level 0 set by a person is stored as no access, never as unset', () => {
  const base = phase0Gate();
  const at = must(dk.findPhoneRecord(base.phone, '101')) + 8;
  const withByte = (byte: number) => {
    const phone = Buffer.from(base.phone);
    phone[at] = byte;
    return { ...base, phone };
  };
  const saved = (byte: number, edit: object, opts?: { zeroAccessIsUnset: boolean }) =>
    dk.applyResidentEdit(withByte(byte), { directoryCode: '101', ...edit }, opts).phone[at];

  assert.strictEqual(saved(0x01, { securityLevel: 0 }), 0x00);
  assert.strictEqual(saved(0xff, { securityLevel: 0 }), 0x00);
  assert.strictEqual(saved(0xff, { securityLevel: 0, elevatorRef: 0 }), 0x00);
  // The elevator reference (4, stored as 3) stays when only zeros are given.
  assert.strictEqual(saved(0x61, { securityLevel: 0, elevatorRef: 0 }), 0x60);
  assert.strictEqual(saved(0xff, { securityLevel: 0, elevatorRef: 4 }), 0x60);
  // Edits that do not name a level leave an unset record unset.
  assert.strictEqual(saved(0xff, { name: 'Lee, Kim' }), 0xff);
  assert.strictEqual(saved(0xff, { elevatorRef: 0 }), 0xff);
  // Decoded values are written back as they were read.
  assert.strictEqual(
    saved(0xff, { securityLevel: 0, elevatorRef: 0 }, { zeroAccessIsUnset: true }),
    0xff,
  );
  assert.strictEqual(
    saved(0x01, { securityLevel: 0, elevatorRef: 1 }, { zeroAccessIsUnset: true }),
    0x00,
  );
  assert.ok(dk.checkRebuild(withByte(0xff), MASTER).ok);
  assert.ok(dk.checkRebuild(withByte(0x00), MASTER).ok);
  assert.ok(dk.checkRoundTrip(withByte(0xff)).ok);
  assert.ok(dk.checkRoundTrip(withByte(0x00)).ok);
  // A blank level is refused, never read as level 0.
  for (const blank of ['', null, undefined])
    assert.throws(() => saved(0x01, { securityLevel: blank }), /Security level must be 0-30/);

  const added = dk.addEntry(base, {
    directoryCode: '103',
    name: 'Park, A',
    securityLevel: 0,
    elevatorRef: 0,
  });
  assert.strictEqual(added.phone[must(dk.findPhoneRecord(added.phone, '103')) + 8], 0x00);
});

test('cards.bin: Mass-Enable records are kept through edits, refused as duplicates, and not unassigned cards', () => {
  const base = phase0Gate();
  assert.deepStrictEqual(dk.parseCardsBin(base.cards).slice(0, 2), [
    { cardNumber: '00508', directoryCode: '101' },
    { cardNumber: '10000', directoryCode: null, massEnable: true, securityLevel: 5 },
  ]);
  assert.deepStrictEqual(dk.residentRows(base).unassignedCards, []);
  assert.ok(dk.checkRoundTrip(base).ok && dk.checkRebuild(base, MASTER).ok);
  const massEnable = (cards: Buffer) => {
    const found: string[] = [];
    dk.forEachCardRecord(cards, (rec) => {
      if (rec[2] === 0xab) found.push(rec.toString('hex'));
    });
    return found;
  };
  const edited = dk.applyResidentEdit(base, { directoryCode: '101', cards: ['00508', '65405'] });
  assert.deepStrictEqual(massEnable(edited.cards), ['2710ab05']);
  assertSaves(base, edited);
  assert.deepStrictEqual(
    massEnable(dk.applyResidentEdit(base, { directoryCode: '101', cards: [] }).cards),
    ['2710ab05'],
  );
  assert.deepStrictEqual(massEnable(dk.deleteResident(base, '101').cards), ['2710ab05']);
  // tidyBoard packs cards in number order from slot 0, Mass-Enable included.
  const tidy = dk.tidyBoard(edited);
  assert.deepStrictEqual(
    dk
      .parseCardsBin(tidy.cards)
      .slice(0, 3)
      .map((c) => c.cardNumber),
    ['00508', '10000', '65405'],
  );
  assert.strictEqual(tidy.cards.subarray(4, 8).toString('hex'), '2710ab05');
  assert.throws(
    () => dk.applyResidentEdit(base, { directoryCode: '102', cards: ['10000'] }),
    (err: Error & { status?: number }) =>
      err.status === 409 &&
      /Card 10000 is already enabled via Mass-Enable \(security level 5\)/.test(err.message),
  );
});

test('tidyBoard: clearUnusedAreaCodes false preserves untouched unused area-code slots', () => {
  const base = phase0Gate();
  const areaOff = dk.namesLayout(base.names, base.areaCodeMode).areaCodeOffset;
  Buffer.from('f207', 'hex').copy(base.names, areaOff);
  const kept = dk.tidyBoard(base, { clearUnusedAreaCodes: false });
  assert.strictEqual(kept.names.subarray(areaOff, areaOff + 2).toString('hex'), 'f207');
  const cleared = dk.tidyBoard(base);
  assert.strictEqual(cleared.names.subarray(areaOff, areaOff + 2).toString('hex'), 'ffff');
});

test('cards.bin: user card numbers are 00000-65405 (higher numbers are board status events)', () => {
  const base = phase0Gate();
  assert.strictEqual(dk.MIN_CARD_NUMBER, 0);
  assert.strictEqual(dk.MAX_CARD_NUMBER, 65405);
  for (const card of ['0', '00000', '65405']) {
    const cards = dk.parseCardsBin(
      dk.applyResidentEdit(base, { directoryCode: '102', cards: [card] }).cards,
    );
    assert.ok(
      cards.some((c) => c.cardNumber === card.padStart(5, '0') && c.directoryCode === '102'),
      card,
    );
  }
  for (const card of ['65406', '65407', '65408']) {
    assert.throws(
      () => dk.applyResidentEdit(base, { directoryCode: '102', cards: [card] }),
      (err: Error & { status?: number }) =>
        (err.status ?? 400) === 400 && /device codes are 00000-65405/.test(err.message),
      card,
    );
  }
});

test('Device Association: the default row passes the validator; bounds outside 00000-65405 are refused', () => {
  assert.deepStrictEqual(dk.DEFAULT_DEVICE_ASSOCIATION, [
    { name: 'Cards', from: '00000', to: '65405' },
  ]);
  assert.deepStrictEqual(
    dk.normalizeDeviceAssociation(dk.DEFAULT_DEVICE_ASSOCIATION),
    dk.DEFAULT_DEVICE_ASSOCIATION,
  );
  assert.deepStrictEqual(dk.normalizeDeviceAssociation([{ name: 'Fobs', from: '0', to: '9' }]), [
    { name: 'Fobs', from: '00000', to: '00009' },
  ]);
  // A list saved under the old upper bound still has to be corrected before it can be saved again.
  for (const to of ['65406', '65407']) {
    assert.throws(
      () => dk.normalizeDeviceAssociation([{ name: 'Cards', from: '00001', to }]),
      (err: Error & { status?: number }) =>
        err.status === 400 && /Row 1: device codes are 00000-65405/.test(err.message),
      to,
    );
  }
});

test('Decoded settings carry requires, the capability a client needs to show them', () => {
  const decoded = dk.decodeGateSettings(Buffer.alloc(64000, 0xff));
  const requires = Object.fromEntries(decoded.map((field) => [field.key, field.requires]));
  assert.deepStrictEqual(
    [
      requires.outsideLineDigit,
      requires.relay0Time,
      requires.relay0ToneHold,
      requires.relay0EntryCodeRangeFrom,
      requires.holdOpenRelay0,
      requires.relay0Elevators,
      requires.relay5Elevators,
      requires.elevator1Elevators,
      requires.sec2tz1Relays,
      requires.holidaysForSecurity,
      requires.apbMode,
      requires.apbScheduleTime,
    ],
    [
      'supportsOutsideLineDigit',
      'supportsRelay0',
      'supportsRelay0',
      'supportsRelay0',
      'supportsRelay0',
      'supportsRelay0',
      'supportsElevators',
      'supportsElevators',
      'supportsSecurityLevels',
      'supportsSecurityLevels',
      'supportsApb',
      'supportsApb',
    ],
  );
  for (const name of [
    'talkTime',
    'relay1Time',
    'holdOpenRelay1',
    'holiday1',
    'systemMessage',
    'facilityCode1',
  ]) {
    const field = decoded.find((entry) => entry.key === name);
    assert.ok(field && !('requires' in field), name);
  }
});

test('decodeGateSettings emits exact kind, min/max, and options; applyGateSettings rejects non-primitives', () => {
  const byKey = new Map(
    dk.decodeGateSettings(Buffer.alloc(64000, 0xff)).map((field) => [field.key, field]),
  );
  assert.strictEqual(byKey.get('holiday1')?.kind, 'monthDay');
  assert.strictEqual(byKey.get('holdOpen1Begin')?.kind, 'time');
  for (const key of ['holdOpen1Days', 'relayPostalSwitch', 'sec2tz1Relays', 'apbScheduleDays']) {
    assert.strictEqual(byKey.get(key)?.kind, 'bitMask', key);
  }
  assert.strictEqual(byKey.get('sec2tz1Floors')?.kind, 'floorMask');
  assert.strictEqual(byKey.get('apbRelaysIn')?.kind, 'relayMask');
  const apbMode = byKey.get('apbMode');
  assert.strictEqual(apbMode?.kind, 'enum');
  assert.deepStrictEqual(apbMode?.options, [
    { value: 'Off', label: 'Off' },
    { value: 'Passive', label: 'Passive' },
    { value: 'Active', label: 'Active' },
    { value: 'Trap', label: 'Trap' },
  ]);
  const relay0Time = byKey.get('relay0Time');
  assert.strictEqual(relay0Time?.kind, 'number');
  assert.strictEqual(relay0Time?.min, 0);
  assert.strictEqual(relay0Time?.max, 99);
  const outsideLineDigit = byKey.get('outsideLineDigit');
  assert.strictEqual(outsideLineDigit?.kind, 'number');
  assert.strictEqual(outsideLineDigit?.min, 0);
  assert.strictEqual(outsideLineDigit?.max, 9);

  assert.throws(
    () => dk.applyGateSettings(Buffer.alloc(64000, 0xff), { displayLine1: { foo: 1 } }),
    (err: Error & { status?: number }) =>
      err.status === 400 && /expected a string or number/.test(err.message),
  );
  // Series 30 bitMask encoders reject short, long, or non-binary strings (while allowing '' on dayMask).
  assert.doesNotThrow(() => dk.applyGateSettings(Buffer.alloc(64000, 0x00), { holdOpen1Days: '' }));
  assert.throws(
    () => dk.applyGateSettings(Buffer.alloc(64000, 0xff), { holdOpen1Days: 'SMTWTFS' }),
    (err: Error & { status?: number }) =>
      err.status === 400 && /7 characters of 0 and 1/.test(err.message),
  );
  assert.throws(
    () => dk.applyGateSettings(Buffer.alloc(64000, 0xff), { holdOpen1Days: '0101' }),
    (err: Error & { status?: number }) =>
      err.status === 400 && /7 characters of 0 and 1/.test(err.message),
  );
  assert.throws(
    () => dk.applyGateSettings(Buffer.alloc(64000, 0xff), { relayPostalSwitch: '0101' }),
    (err: Error & { status?: number }) =>
      err.status === 400 && /8 characters of 0 and 1/.test(err.message),
  );
  assert.throws(
    () => dk.applyGateSettings(Buffer.alloc(64000, 0xff), { sec2tz1Relays: '101' }),
    (err: Error & { status?: number }) =>
      err.status === 400 && /19 characters of 0 and 1/.test(err.message),
  );
});
