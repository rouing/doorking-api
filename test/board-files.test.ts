// Run with: node --test test/board-files.test.ts
import test from 'node:test';
import assert from 'node:assert';
import * as dk from '../index.ts';

// names.bin -> { key: value }.
const gateSettingsJson = (buf: Buffer): Record<string, string> =>
  Object.fromEntries(dk.decodeGateSettings(buf).map((setting) => [setting.key, setting.value]));

const DIRECTORY_OFFSET = 0xf80;
const ENTRY_SIZE = 20;

// Builds a names.bin with the given directory entries ({ code, name, flag }).
// A trailing non-matching entry stops the parser, mirroring a real board image.
function namesBinWith(entries) {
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
    { code: '000', name: '', flag: 0x00 },      // resident, blank name
    { code: '002', name: 'Resident A', flag: 0x20 }, // resident, named
    { code: '010', name: 'Resident B', flag: 0x20 }, // resident, named
    { code: '901', name: 'Vendor', flag: 0x01 }, // vendor
  ]);
  assert.deepStrictEqual(dk.namesResidentCounts(buf), [3, 1]);
});

test('namesResidentCounts: vendor bit is isolated, not an equality on the whole byte', () => {
  // A vendor that also carries the 0x20 ("named/active") bit must still count as a vendor.
  const buf = namesBinWith([
    { code: '005', name: 'Resident', flag: 0x20 },
    { code: '906', name: 'Vendor', flag: 0x21 }, // 0x20 | 0x01
  ]);
  assert.deepStrictEqual(dk.namesResidentCounts(buf), [1, 1]);
});

test('namesResidentCounts: residents + vendors equals the occupied directory size', () => {
  const entries = [];
  for (let i = 0; i < 20; i++) entries.push({ code: String(i).padStart(3, '0'), name: `R${i}`, flag: 0x20 });
  for (let i = 0; i < 5; i++) entries.push({ code: String(900 + i), name: `V${i}`, flag: 0x01 });
  const [residents, vendors] = dk.namesResidentCounts(namesBinWith(entries));
  assert.strictEqual(residents, 20);
  assert.strictEqual(vendors, 5);
  assert.strictEqual(residents + vendors, entries.length);
});

const HOLDOPEN_OFFSET = 0x6f;
// One hold-open record: hour byte 0x80|PM|bcdHour, bcd minute, and day bits (bit7=Sun .. bit1=Sat).
function holdOpenRow(beginHour, beginPm, endHour, endPm, dayIdxs) {
  const hr = (h, pm) => 0x80 | (pm ? 0x20 : 0) | (((Math.floor(h / 10) << 4) | (h % 10)));
  let flags = 0;
  for (const d of dayIdxs) flags |= 1 << (7 - d);
  return [hr(beginHour, beginPm), 0, hr(endHour, endPm), 0, flags];
}

// Settings decoded from names.bin (decodeGateSettings): security time zones (real L5 TZ1 sample bytes), facility codes,
// elevator relays and hold-open rows.
test('gate settings decode security, facility, elevator and hold-open bytes', () => {
  const buf = Buffer.alloc(64000, 0xff);
  // L5 TZ1: 10AM-4PM, Mon/Wed/Fri, relays 1+18, floors 1+8.
  [0x90, 0x00, 0xa4, 0x00, 0x54, 0x80, 0x00, 0x40, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x81].forEach((b, k) => { buf[0x303 + k] = b; });
  buf[0x1e] = 0; buf[0x1f] = 123; buf[0x32] = 0x00; // facility code 1 = 123, enabled
  buf[0xc6] = 0x15; buf[0x97] = 120; // elevator relay 1 -> elevators 1,3,5 for 120 s
  holdOpenRow(11, false, 1, true, [1]).forEach((b, k) => { buf[HOLDOPEN_OFFSET + k] = b; }); // row 1: 11AM-1PM, Monday
  const v = Object.fromEntries(dk.decodeGateSettings(buf).map((f) => [f.key, f.value]));
  assert.deepStrictEqual([v.sec5tz1Begin, v.sec5tz1End, v.sec5tz1Days, v.sec5tz1Relays, v.sec5tz1Floors],
    ['10:00', '16:00', '0101010', '0100000000000000001', '1,8']);
  assert.deepStrictEqual([v.sec7tz1Days, v.sec7tz1Floors], ['', '']); // an untouched (0xFF) record reads as empty
  assert.deepStrictEqual([v.facilityEnabled, v.facilityCode1, v.facilityCode2], ['Yes', '123', '']);
  assert.deepStrictEqual([v.elevator1Elevators, v.elevator1Time], ['10101000', '120']);
  assert.deepStrictEqual([v.holdOpen1Begin, v.holdOpen1End, v.holdOpen1Days], ['11:00', '13:00', '0100000']);
});

test('gate settings: hold-open relay fields encode one byte per relay, bit per row', () => {
  const buf = Buffer.alloc(64000, 0);
  const { buffer: out } = dk.applyGateSettings(buf, { holdOpenRelay0: '10000001', holdOpenRelay2: '01000000' });
  assert.strictEqual(out[0x5c], 0x81);
  assert.strictEqual(out[0x5e], 0x02);
  const s = gateSettingsJson(out);
  assert.strictEqual(s.holdOpenRelay0, '10000001');
  assert.strictEqual(s.holdOpenRelay1, '00000000');
});

// Anti-Pass Back (names.bin block 20). Expected bytes are the ones DoorKing32 wrote in the one-change diffs.
const apbBytes = (buf) => buf.subarray(0xa04, 0xa41).toString('hex');

test('Anti-Pass Back: an all-0xFF block 20 reads as unset', () => {
  const s = gateSettingsJson(Buffer.alloc(64000, 0xff));
  assert.deepStrictEqual(
    [s.apbMode, s.apbRelaysIn, s.apbRelaysOut, s.apbCounterEvery, s.apbCounterReset, s.apbResyncAll,
      s.apbResyncList, s.apbScheduleEnabled, s.apbScheduleDays, s.apbScheduleTime],
    ['Off', '', '', 'Off', '', 'No', '', 'No', '0000000', ''],
  );
});

test('Anti-Pass Back: settings encode to the bytes DoorKing32 writes', () => {
  const base = Buffer.alloc(64000, 0xff);
  const { buffer, map } = dk.applyGateSettings(base, {
    apbMode: 'Trap', apbRelaysIn: '18,0,5', apbRelaysOut: '2', apbCounterEvery: '30 Mins', apbCounterReset: '123',
    apbResyncList: '11111,,,,55555', apbScheduleEnabled: 'Yes', apbScheduleDays: '1100011', apbScheduleTime: '23:45',
  });
  const b = (o) => buffer[o];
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
  assert.ok(buffer.subarray(0xa1a, 0xa29).every((x) => x === 0xff), 'unmapped bytes untouched');
  assert.deepStrictEqual([...map].flatMap((v, i) => (v ? [i] : [])), [20]);
  // Round trip.
  const s = gateSettingsJson(buffer);
  assert.strictEqual(s.apbRelaysIn, '0,5,18');
  assert.strictEqual(s.apbResyncList, '11111,,,,55555');
  assert.strictEqual(s.apbScheduleDays, '1100011');
  assert.strictEqual(s.apbScheduleTime, '23:45');
});

test('Anti-Pass Back: observed values for mode, re-sync all, days and time', () => {
  const base = Buffer.alloc(64000, 0xff);
  const one = (changes) => dk.applyGateSettings(base, changes).buffer;
  assert.deepStrictEqual(['Passive', 'Active', 'Trap'].map((m) => one({ apbMode: m })[0xa04]), [1, 2, 3]);
  assert.deepStrictEqual(['15 Mins', 'Hour'].map((m) => one({ apbCounterEvery: m })[0xa19]), [1, 3]);
  assert.strictEqual(one({ apbResyncAll: 'Yes' })[0xa2b], 0x00);
  assert.strictEqual(one({ apbScheduleTime: '02:00' }).subarray(0xa3f, 0xa41).toString('hex'), '8200');
  assert.strictEqual(one({ apbScheduleTime: '14:30' }).subarray(0xa3f, 0xa41).toString('hex'), 'a230');
  // Sun..Sat asymmetric check: Sun = 01 at 0xA38, Mon = 02 at 0xA39, Wed = 04 at 0xA3B, Sat = 07 at 0xA3E.
  assert.strictEqual(one({ apbScheduleDays: '1000000' }).subarray(0xa38, 0xa3f).toString('hex'), '01ffffffffffff');
  assert.strictEqual(one({ apbScheduleDays: '0100000' }).subarray(0xa38, 0xa3f).toString('hex'), 'ff02ffffffffff');
  assert.strictEqual(one({ apbScheduleDays: '0001000' })[0xa3b], 0x04);
  assert.strictEqual(one({ apbScheduleDays: '0000001' }).subarray(0xa38, 0xa3f).toString('hex'), 'ffffffffffff07');
  assert.strictEqual(gateSettingsJson(one({ apbScheduleDays: '1000000' })).apbScheduleDays, '1000000');
  assert.strictEqual(gateSettingsJson(one({ apbScheduleDays: '0000001' })).apbScheduleDays, '0000001');
});

test('namesLayout: detects 10-AC-over-IP names.bin (64,000 B, dir @ 0xF80, area codes @ 0x44)', () => {
  const buf = Buffer.alloc(64000, 0xff);
  buf[0x44] = 0xf2; buf[0x45] = 0x14; // area code "214" in 10-AC table; 0xA41..0xC3E remains 0xFF
  buf.write('DOE, JOHN      ', 0xf80, 'latin1');
  buf[0xf80 + 15] = 0x20;
  buf.write(' 001', 0xf80 + 16, 'latin1');
  const layout = dk.namesLayout(buf);
  assert.deepStrictEqual(layout, { areaCodeMode: 10, areaCodeOffset: 0x44, areaCodeSlots: 10, directoryOffset: 0xf80 });
  const parsed = dk.parseNamesBin(buf);
  assert.strictEqual(parsed.areaCodeMode, 10);
  assert.deepStrictEqual(parsed.areaCodes, ['214']);
  assert.strictEqual(parsed.directory[0].directoryCode, '001');
});

test('Anti-Pass Back: clearing returns block 20 settings to 0xFF; bad values are rejected', () => {
  const set = dk.applyGateSettings(Buffer.alloc(64000, 0xff), {
    apbMode: 'Active', apbRelaysIn: '1', apbCounterEvery: 'Hour', apbCounterReset: '5', apbResyncList: ',,,,',
    apbScheduleEnabled: 'Yes', apbScheduleDays: '1111111', apbScheduleTime: '01:00',
  }).buffer;
  assert.notStrictEqual(apbBytes(set), 'ff'.repeat(0x3d));
  const cleared = dk.applyGateSettings(set, {
    apbMode: 'Off', apbRelaysIn: '', apbRelaysOut: '', apbCounterEvery: 'Off', apbCounterReset: '', apbResyncAll: 'No',
    apbResyncList: '', apbScheduleEnabled: 'No', apbScheduleDays: '0000000', apbScheduleTime: '',
  }).buffer;
  assert.strictEqual(apbBytes(cleared), 'ff'.repeat(0x3d));
  const bad = (changes, re) => assert.throws(() => dk.applyGateSettings(Buffer.alloc(64000, 0xff), changes), re);
  bad({ apbRelaysIn: '0,1,2,3,4,5,6,7,8,9,10' }, /up to 10 relays/);
  bad({ apbRelaysOut: '19' }, /relays 0-18/);
  bad({ apbMode: 'On' }, /one of Off, Passive, Active, Trap/);
  bad({ apbResyncList: '1,2' }, /5 comma-separated/);
  bad({ apbResyncList: '0,,,,' }, /numbers 1-65535/);
});

test('Outside line digit at 0x1D: 9 -> 09, 0 -> 00, blank -> FF (matches DoorKing32)', () => {
  const base = Buffer.alloc(64000, 0xff);
  const one = (v) => dk.applyGateSettings(base, { outsideLineDigit: v });
  assert.strictEqual(one('9').buffer[0x1d], 0x09);
  assert.strictEqual(one('0').buffer[0x1d], 0x00);
  assert.strictEqual(dk.applyGateSettings(one('9').buffer, { outsideLineDigit: '' }).buffer[0x1d], 0xff);
  assert.deepStrictEqual(one('9').bytes, [{ offset: 0x1d, from: 0xff, to: 0x09 }]);
  assert.strictEqual(gateSettingsJson(one('0').buffer).outsideLineDigit, '0');
  assert.throws(() => one('12'), /a digit 0-9/);
  assert.throws(() => one('*'), /a digit 0-9/);
});

test('Read-only System fields from the decompiled DoorKing32: dial type, multiple systems, memory, chips, download stamps', () => {
  const names = Buffer.alloc(64000, 0xff);
  const get = () => gateSettingsJson(names);
  const keys = ['dialType', 'multipleSystems', 'systemMemory', 'memoryChips', 'downloadStamp1', 'downloadStamp2'];
  assert.deepStrictEqual(keys.map((k) => get()[k]), ['', '', '', '', '', '']); // all 0xFF: nothing recorded
  names[0x0f] = 0x0a; names[0x06] = 0x01; names[0xfb] = 0x05;
  Buffer.from('00f9e0' + '0182b0', 'hex').copy(names, 0xbf); // memory 3000: 0xF80 + 3000 * 20, 0x10D80 + 3000 * 10
  Buffer.from('70bfec6a' + '75bfec6a', 'hex').copy(names, 0x15);
  assert.deepStrictEqual(keys.map((k) => get()[k]),
    ['Tone', 'Yes', '3000', 'Anti-pass back', '2026-11-05 17:40:00 UTC', '2026-11-05 17:40:05 UTC']);
  names[0x0f] = 0x01; names[0x06] = 0x0a; names[0xfb] = 0x00;
  Buffer.from('005da0' + '013490', 'hex').copy(names, 0xbf); // memory 1000
  assert.deepStrictEqual(['dialType', 'multipleSystems', 'systemMemory', 'memoryChips'].map((k) => get()[k]), ['Rotary', 'No', '1000', 'Standard']);
  // Values that don't fit are shown raw rather than guessed.
  names[0x0f] = 0x07; names[0xfb] = 0x02; names[0xc4] = 0x91;
  assert.deepStrictEqual(['dialType', 'memoryChips', 'systemMemory'].map((k) => get()[k]), ['? (0x7)', '? (0x2)', '? (005da0013491)']);
  Buffer.from('00000000', 'hex').copy(names, 0x15);
  assert.strictEqual(get().downloadStamp1, '? (00000000)');
  for (const k of keys) assert.throws(() => dk.applyGateSettings(names, { [k]: '' }), /read-only/);
});

test('Talk time at 0x10 is seconds (minutes * 60 + seconds); facility codes are 0-255', () => {
  const base = Buffer.alloc(64000, 0xff);
  const one = (changes) => dk.applyGateSettings(base, changes).buffer;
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
    relay0EntryCodeRangeFrom: '1234', relay0EntryCodeRangeTo: '5678', relay2EntryCodeRangeFrom: '2345', relay2EntryCodeRangeTo: '6789',
  }).buffer;
  assert.strictEqual(r.subarray(0xac, 0xb8).toString('hex'), '12345678ffffffff23456789');
  assert.strictEqual(gateSettingsJson(r).relay2EntryCodeRangeTo, '6789');
});

test('Relay / Elevator table: relay 0 at 0xF7, relays 1-18 at 0x230 + relay (matches DoorKing32)', () => {
  const r = dk.applyGateSettings(Buffer.alloc(64000, 0), { relay0Elevators: '10000000', relay2Elevators: '00100000', relay5Elevators: '10000000' });
  assert.deepStrictEqual(r.bytes, [{ offset: 0xf7, from: 0, to: 0x01 }, { offset: 0x232, from: 0, to: 0x04 }, { offset: 0x235, from: 0, to: 0x01 }]);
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
  const r = dk.applyGateSettings(base, { relayPostalSwitch: '11000000', relayRotaryDial9: '11000000' });
  assert.deepStrictEqual(r.bytes, [{ offset: 0x41, from: 0x02, to: 0x03 }, { offset: 0x42, from: 0x02, to: 0x03 }]);
});

test('decodeFileText: hex text is a file; a message from DKS Cloud is refused', () => {
  assert.deepStrictEqual([...dk.decodeFileText(' 0aFF\n')], [0x0a, 0xff]);
  assert.throws(() => dk.decodeFileText('Session not found'), /other than a file: Session not found/);
  assert.throws(() => dk.decodeFileText('ABC'), /other than a file/); // odd length
});

// Phase 0 (CONNTYPESPLAN.MD): rcv_out framing, relay 1 range mirror, phone leading zeros, non-MemPLUS byte 8,
// Mass-Enable cards and board status events.

// rcv_out record: month 1, day 2, 08:00 am, the given type, 2-byte number (hex) and relay byte.
const rcvRec = (type: number, number: string, relay = 0x00, admit = true) =>
  Buffer.concat([Buffer.from([0x01, 0x02, 0x08 | (admit ? 0x40 : 0), 0x00, type]), Buffer.from(number, 'hex'), Buffer.from([relay, 0xff, 0xff])]);
const ringTrailer = (wrapped: boolean, next: number) =>
  Buffer.concat([Buffer.from([0x99, 0x99, wrapped ? 0x99 : 0x55]), Buffer.from((0xa0000 + next * 10).toString(16).padStart(6, '0'), 'hex')]);
const codes = (records) => records.map((record) => record.code);

test('orderRcvOut: TMP.BIN unwrapped / wrapped ring, flat incremental records, empty buffer', () => {
  const ring = [rcvRec(0, '0101'), rcvRec(0, '0102'), rcvRec(0, '0103'), Buffer.alloc(10, 0xff)];
  const at = new Date('2026-03-01T00:00:00Z');
  // Not wrapped (byte 2 = 0x55): only the records before the next write index.
  assert.deepStrictEqual(codes(dk.orderRcvOut(Buffer.concat([...ring, ringTrailer(false, 3)]), at)), ['0101', '0102', '0103']);
  // Wrapped (byte 2 = 0x99): oldest is at the next write index.
  const wrapped = [rcvRec(0, '0104'), rcvRec(0, '0102'), rcvRec(0, '0103')];
  assert.deepStrictEqual(codes(dk.orderRcvOut(Buffer.concat([...wrapped, ringTrailer(true, 1)]), at)), ['0102', '0103', '0104']);
  // Byte 0 is always the 0x99 magic: it does not mean wrapped.
  assert.deepStrictEqual(codes(dk.orderRcvOut(Buffer.concat([...wrapped, ringTrailer(false, 1)]), at)), ['0104']);
  // Incremental pull: N x 10 bytes, no trailer, board order kept, blank records dropped.
  assert.deepStrictEqual(codes(dk.orderRcvOut(Buffer.concat(ring), at)), ['0101', '0102', '0103']);
  // 6 trailing bytes without the 99 99 magic are not a trailer.
  assert.strictEqual(dk.orderRcvOut(Buffer.concat([...ring.slice(0, 3), Buffer.from('000000000000', 'hex')]), at).length, 3);
  assert.deepStrictEqual(dk.orderRcvOut(Buffer.alloc(0), at), []);
  assert.deepStrictEqual([...dk.decodeFileText(' \n')], []);
});

test('decodeRcvEvent: board status events 0xFF80-0xFFFF have their DoorKing32 text, alarms flagged, no lookup', () => {
  const ev = (number: string) => dk.decodeRcvEvent({ raw: rcvRec(0x02, number).toString('hex') });
  assert.strictEqual(Object.keys(dk.BOARD_STATUS_EVENTS).length, 35);
  assert.deepStrictEqual(
    Object.entries(dk.BOARD_STATUS_EVENTS).filter(([, e]) => e.alarm).map(([code]) => Number(code).toString(16)),
    ['ff81', 'ffa0', 'ffe1', 'ffe2', 'fff2', 'fff4']);
  const close = ev('ff80');
  assert.deepStrictEqual([close.eventType, close.number, close.name, close.lookup, close.alarm, close.access, close.relay],
    ['Board Status', '65408', 'Gate Close Edge Activated', null, undefined, '', '']);
  for (const [number, name] of [['ff81', 'Gate Shut Down'], ['ffa0', 'Gate Shut Down'], ['ffe1', 'Gate Forced'],
    ['ffe2', 'Gate Obstruction'], ['fff2', 'Pedestrian Gate Stuck Open'], ['fff4', '1601 Obstruction']]) {
    assert.deepStrictEqual([ev(number).name, ev(number).alarm, ev(number).lookup], [name, true, null], number);
  }
  assert.deepStrictEqual([ev('fffd').name, ev('fffd').alarm], ['Gate Open Edge Activated', undefined]);
  assert.deepStrictEqual([ev('ff90').name, ev('ff90').eventType, ev('ff90').lookup], ['Board status 0xFF90', 'Board Status', null]);
  // A user card number stays a card lookup (what the access audit counts as unknown cards).
  assert.deepStrictEqual([ev('ff7d').eventType, ev('ff7d').lookup, ev('ff7d').number], ['Cards', 'card', '65405']);
  assert.deepStrictEqual(dk.decodeRcvRelayNumbers({ raw: rcvRec(0x02, 'ffe1').toString('hex') }), []);
});

test('decodeRcvEvent: relay byte 7 is relay 0-2 or Tracker relays 3-18, with the gate\'s relay labels', () => {
  const relay = (flags: number, labels?: Record<string, string>) =>
    dk.decodeRcvEvent({ raw: rcvRec(0x02, '01f8', flags).toString('hex') }, labels).relay;
  assert.deepStrictEqual([0x12, 0x00, 0x01, 0x02, 0x11].map((flags) => relay(flags)), ['Relay 0', 'Relay 1', 'Relay 2', 'Relay 3', 'Relay 18']);
  const labels = { 0: 'Pool', 1: 'Main Gate', 2: 'Exit', 3: 'Garage', 18: 'Back Door' };
  assert.deepStrictEqual([0x12, 0x00, 0x01, 0x02, 0x03, 0x11].map((flags) => relay(flags, labels)),
    ['Pool', 'Main Gate', 'Exit', 'Garage', 'Relay 4', 'Back Door']);
  assert.deepStrictEqual([0xfc, 0xfd, 0xfe, 0xff].map((flags) => relay(flags, labels)),
    ['Pool, Main Gate', 'Pool, Exit', 'Main Gate, Exit', 'Pool, Main Gate, Exit']);
  assert.strictEqual(relay(0xfe), 'Relay 1, Relay 2');
  assert.strictEqual(relay(0x20), '');
});

test('readPhoneFields / writePhoneFields (255 area codes): leading zeros in byte 3\'s high nibble', () => {
  const cases: [string | null, string][] = [
    ['0123456', 'a1e240'], ['0001234', 'c004d2'], ['0000000', 'f00000'], ['0000009', 'f00009'],
    ['9999999', '98967f'], ['5551234', Number(5551234).toString(16).padStart(6, '0')], [null, 'ffffff'],
  ];
  for (const [phone, bytes] of cases) {
    const rec = Buffer.alloc(10, 0xff);
    dk.writePhoneFields(rec, 0, { areaCodeIndex: 2, phone }, 255);
    assert.strictEqual(rec.subarray(3, 6).toString('hex'), bytes, String(phone));
    assert.deepStrictEqual(dk.readPhoneFields(rec, 255), { areaCodeIndex: 2, phone }, String(phone));
  }
  // A number written without the leading-zero nibble reads as written (no padding added).
  assert.strictEqual(dk.readPhoneFields(Buffer.from('f1010201e240ffff01ff', 'hex')).phone, '123456');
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
  for (const [from, to] of [[0x100, 0x114], [0x144, 0x145], [0x179, 0x18d]]) names.fill(0x20, from, to);
  names.set([1, 2, 3, 4], 0); // master code 1234
  names[0x40] = 3;
  names.set([0x99, 0x99], 0xb2); // relay 1 range "to" 9999, its 0x013 mirror blank (as pulled from real gates)
  if (!memPlus) names[0xfb] = 0x00;
  for (const [o, n, code] of [[0xf80, 'Lee, K', ' 101'], [0xf94, 'Smith, J', ' 102']] as [number, string, string][]) {
    names.write(n.padEnd(15, ' '), o, 15, 'latin1');
    names[o + 15] = 0x20;
    names.write(code, o + 16, 4, 'latin1');
  }
  const access = memPlus ? 0x21 : 0xff;
  const phone = Buffer.alloc(30080, 0xff);
  Buffer.from([0xf1, 0x01, 0xff, 0xff, 0xff, 0xff, 0x12, 0x34, access, 0xff]).copy(phone, 0);
  Buffer.from([0xf1, 0x02, 0xff, 0xff, 0xff, 0xff, 0x56, 0x78, access, 0xff]).copy(phone, 10);
  const cards = Buffer.alloc(32000, 0xff);
  Buffer.from([0x01, 0xf8, 0xf1, 0x01, 0x27, 0x10, 0xab, 0x05]).copy(cards, 0); // 00504 -> 101; 10000 Mass-Enable level 5
  return { names, phone, cards };
}
const MASTER = { masterCode: '1234' };
// What writeCacheFiles requires of an edit: decode + build from the base gives the edited files back.
const assertSaves = (base, edited) => {
  const built = dk.buildFiles(base, dk.decodeWorking(edited), MASTER);
  for (const n of ['names', 'phone', 'cards']) assert.ok(built[n].equals(edited[n]), `${n}.bin round-trips`);
};

test('relay 1 entry code range "to" is mirrored to names.bin 0x013-0x014; pull checks still pass', () => {
  const base = phase0Gate();
  assert.ok(dk.checkRoundTrip(base).ok);
  assert.ok(dk.checkRebuild(base, MASTER).ok);
  const { buffer, changed } = dk.applyGateSettings(base.names, { relay1EntryCodeRangeTo: '5000' });
  assert.deepStrictEqual([buffer.subarray(0xb2, 0xb4).toString('hex'), buffer.subarray(0x13, 0x15).toString('hex')], ['5000', '5000']);
  assert.deepStrictEqual(changed.map((c) => c.key), ['relay1EntryCodeRangeTo']);
  assert.strictEqual(dk.decodeGateSettings(buffer).filter((s) => s.offset === 0x13).length, 0); // read from 0x0B2 only
  const edited = { ...base, names: buffer };
  assertSaves(base, edited);
  assert.ok(dk.checkRoundTrip(edited).ok && dk.checkRebuild(edited, MASTER).ok, 'a pull of the sent files checks');
  // Cleared back to blank: both copies FF FF.
  const cleared = dk.applyGateSettings(buffer, { relay1EntryCodeRangeTo: '' }).buffer;
  assert.deepStrictEqual([cleared.subarray(0xb2, 0xb4).toString('hex'), cleared.subarray(0x13, 0x15).toString('hex')], ['ffff', 'ffff']);
  assertSaves(edited, { ...base, names: cleared });
  assertSaves(base, { ...base, names: cleared });
  // Unchanged value: the mirror is left as pulled.
  assert.strictEqual(dk.applyGateSettings(base.names, { relay1EntryCodeRangeTo: '9999' }).buffer.subarray(0x13, 0x15).toString('hex'), 'ffff');
});

test('non-MemPLUS boards: phone byte 8 = 0xFF reads as security level 0 / elevator 0 and is kept on rebuilds', () => {
  const base = phase0Gate({ memPlus: false });
  assert.deepStrictEqual(dk.parsePhoneBin(base.phone).map((p) => [p.securityLevel, p.elevatorRef]), [[0, 0], [0, 0]]);
  assert.ok(dk.checkRoundTrip(base).ok);
  assert.ok(dk.checkRebuild(base, MASTER).ok);
  const renamed = dk.applyResidentEdit(base, { directoryCode: '101', name: 'Lee, Kim' });
  assert.strictEqual(renamed.phone[8], 0xff);
  assertSaves(base, renamed);
  // Setting a security level starts from elevator reference 1, not 8.
  const level = dk.applyResidentEdit(base, { directoryCode: '101', securityLevel: 3 });
  assert.deepStrictEqual([level.phone[8], dk.parsePhoneBin(level.phone)[0].elevatorRef], [0x03, 1]);
  assertSaves(base, level);
  // Setting an elevator reference starts from security level 0, not 31.
  const elevator = dk.applyResidentEdit(base, { directoryCode: '101', elevatorRef: 4 });
  assert.deepStrictEqual([elevator.phone[8], dk.parsePhoneBin(elevator.phone)[0].securityLevel], [0x60, 0]);
  // Both back to 0 restores 0xFF.
  assert.strictEqual(dk.applyResidentEdit(level, { directoryCode: '101', securityLevel: 0, elevatorRef: 0 }).phone[8], 0xff);
  assert.throws(() => dk.applyResidentEdit(base, { directoryCode: '101', securityLevel: 2, elevatorRef: 0 }), /Elevator reference must be 1-8/);
  // A new code on a non-MemPLUS board gets 0xFF too, and the result saves.
  const added = dk.addEntry(base, { directoryCode: '103', name: 'Park, A', phone: '0123456' });
  const record = dk.parsePhoneBin(added.phone).find((p) => p.directoryCode === '103');
  assert.deepStrictEqual([record.securityLevel, record.elevatorRef, record.phone], [0, 0, '012-3456']);
  assert.strictEqual(added.phone[dk.findPhoneRecord(added.phone, '103') + 8], 0xff);
  assertSaves(base, added);
  // A MemPLUS board's new code keeps 0x01.
  const memPlus = dk.addEntry(phase0Gate(), { directoryCode: '103', name: 'Park, A' });
  assert.strictEqual(memPlus.phone[dk.findPhoneRecord(memPlus.phone, '103') + 8], 0x01);
});

test('cards.bin: Mass-Enable records are kept through edits, refused as duplicates, and not unassigned cards', () => {
  const base = phase0Gate();
  assert.deepStrictEqual(dk.parseCardsBin(base.cards).slice(0, 2), [
    { cardNumber: '00504', directoryCode: '101' }, { cardNumber: '10000', directoryCode: null, massEnable: true, securityLevel: 5 }]);
  assert.deepStrictEqual(dk.residentRows(base).unassignedCards, []);
  assert.ok(dk.checkRoundTrip(base).ok && dk.checkRebuild(base, MASTER).ok);
  const massEnable = (cards: Buffer) => {
    const found: string[] = [];
    dk.forEachCardRecord(cards, (rec) => { if (rec[2] === 0xab) found.push(rec.toString('hex')); });
    return found;
  };
  const edited = dk.applyResidentEdit(base, { directoryCode: '101', cards: ['00504', '65405'] });
  assert.deepStrictEqual(massEnable(edited.cards), ['2710ab05']);
  assertSaves(base, edited);
  assert.deepStrictEqual(massEnable(dk.applyResidentEdit(base, { directoryCode: '101', cards: [] }).cards), ['2710ab05']);
  assert.deepStrictEqual(massEnable(dk.deleteResident(base, '101').cards), ['2710ab05']);
  // tidyBoard packs cards in number order from slot 0, Mass-Enable included.
  const tidy = dk.tidyBoard(edited);
  assert.deepStrictEqual(dk.parseCardsBin(tidy.cards).slice(0, 3).map((c) => c.cardNumber), ['00504', '10000', '65405']);
  assert.strictEqual(tidy.cards.subarray(4, 8).toString('hex'), '2710ab05');
  assert.throws(() => dk.applyResidentEdit(base, { directoryCode: '102', cards: ['10000'] }),
    (err: Error & { status?: number }) => err.status === 409 && /Card 10000 is already enabled via Mass-Enable \(security level 5\)/.test(err.message));
});

test('cards.bin: user card numbers are 00001-65405 (higher numbers are board status events)', () => {
  const base = phase0Gate();
  assert.strictEqual(dk.MAX_CARD_NUMBER, 65405);
  assert.ok(dk.parseCardsBin(dk.applyResidentEdit(base, { directoryCode: '102', cards: ['65405'] }).cards).some((c) => c.cardNumber === '65405'));
  for (const card of ['65406', '65408', '0']) {
    assert.throws(() => dk.applyResidentEdit(base, { directoryCode: '102', cards: [card] }),
      (err: Error & { status?: number }) => (err.status ?? 400) === 400 && /device codes are 00001-65405/.test(err.message), card);
  }
});
