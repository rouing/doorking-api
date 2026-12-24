import assert from 'node:assert/strict';
import test from 'node:test';
import { assertDefined, must } from './helpers/assert.ts';
import {
  buildTxMarker1812,
  decodeRcv1812Event,
  decodeRcv1812RelayNumbers,
  dedupKey1812,
  EVENT_TABLE_1812,
  formatTime1812,
  hasValidDate1812,
  hour241812,
  isEmailSent1812,
  minuteRawPrefix1812,
  normalizeRaw1812,
  orderRcvOut1812,
  parseRcv1812Raw,
  RCV_1812_FILE_SIZE,
  RCV_1812_HEADER_SIZE,
  RCV_1812_RECORD_SIZE,
  RCV_1812_RING_RECORDS,
  recordTime1812,
} from '../src/board-1812-events.ts';
import { footageApplies } from '../src/snapshot-files.ts';

function makeBuf(opts: { flags: number; head: number; tail: number }): Buffer {
  const buf = Buffer.alloc(RCV_1812_FILE_SIZE, 0xff);
  buf[0] = opts.flags;
  buf.writeUInt16LE(opts.head, 1);
  buf.writeUInt16LE(opts.tail, 3);
  return buf;
}

function writeRec(
  buf: Buffer,
  idx: number,
  fields: {
    month: number;
    day: number;
    minute: number;
    hour: number;
    emailSent?: boolean;
    dirCode?: number;
    reserved?: number;
    device?: number;
    event: number;
    relays?: number;
    pad0?: number;
    pad1?: number;
  },
): void {
  const off = RCV_1812_HEADER_SIZE + idx * RCV_1812_RECORD_SIZE;
  const device = fields.device ?? 0;
  buf[off + 0] = fields.month;
  buf[off + 1] = fields.day;
  buf[off + 2] = fields.minute;
  buf[off + 3] = (fields.hour & 0x1f) | (fields.emailSent ? 0x80 : 0);
  buf[off + 4] = fields.dirCode ?? 0;
  buf[off + 5] = fields.reserved ?? 0;
  buf[off + 6] = device & 0xff;
  buf[off + 7] = (device >> 8) & 0xff;
  buf[off + 8] = (device >> 16) & 0xff;
  buf[off + 9] = fields.event;
  buf[off + 10] = fields.relays ?? 0;
  buf[off + 11] = fields.pad0 ?? 0;
  buf[off + 12] = fields.pad1 ?? 0;
}

test('empty RCV_OUT.BIN header (0xFF) and short buffer return [] and null marker', () => {
  const empty = makeBuf({ flags: 0xff, head: 0, tail: 0 });
  assert.deepEqual(orderRcvOut1812(empty, new Date(2026, 11, 19)), []);
  assert.equal(buildTxMarker1812(empty), null);
  assert.deepEqual(orderRcvOut1812(Buffer.alloc(4, 0), new Date(2026, 11, 19)), []);
  assert.equal(buildTxMarker1812(Buffer.alloc(4, 0)), null);
});

test('unwrapped header orders records 0..head-1 oldest to newest', () => {
  const buf = makeBuf({ flags: 0x00, head: 3, tail: 3 });
  writeRec(buf, 0, { month: 12, day: 1, minute: 10, hour: 8, event: 0x01 });
  writeRec(buf, 1, { month: 12, day: 2, minute: 20, hour: 9, event: 0x02 });
  writeRec(buf, 2, { month: 12, day: 3, minute: 30, hour: 10, event: 0x03 });
  const records = orderRcvOut1812(buf, new Date(2026, 11, 19));
  assert.equal(records.length, 3);
  assert.deepEqual(
    records.map((r) => r.day),
    [1, 2, 3],
  );
  assert.deepEqual(
    records.map((r) => r.codeType),
    [0x01, 0x02, 0x03],
  );
  assert.equal(buildTxMarker1812(buf), '500');
});

test('wrapped header (b[0] & 1) starts at (head+1)%500 and ends at head', () => {
  const buf = makeBuf({ flags: 0x01, head: 2, tail: 500 });
  for (let i = 0; i < RCV_1812_RING_RECORDS; i++) {
    writeRec(buf, i, {
      month: 5,
      day: (i % 28) + 1,
      minute: i % 60,
      hour: i % 24,
      event: i % 0x35,
    });
  }
  const records = orderRcvOut1812(buf, new Date(2026, 5, 1));
  assert.equal(records.length, 500);
  // 1-based head=2 -> 0-based newest=1, oldest=2
  assert.equal(must(records[0]).day, (2 % 28) + 1);
  assert.equal(must(records[499]).day, (1 % 28) + 1);
});

test('head === 0 maps to 499 and tail < head clamps head to tail', () => {
  const zeroHead = makeBuf({ flags: 0x00, head: 0, tail: 500 });
  writeRec(zeroHead, 0, { month: 1, day: 1, minute: 0, hour: 0, event: 0x00 });
  writeRec(zeroHead, 499, { month: 1, day: 2, minute: 5, hour: 12, event: 0x01 });
  const fromZero = orderRcvOut1812(zeroHead, new Date(2026, 2, 1));
  assert.deepEqual(
    fromZero.map((r) => r.day),
    [1, 2],
  );

  const clamped = makeBuf({ flags: 0x00, head: 10, tail: 2 });
  writeRec(clamped, 0, { month: 3, day: 10, minute: 0, hour: 1, event: 0x01 });
  writeRec(clamped, 1, { month: 3, day: 11, minute: 0, hour: 2, event: 0x02 });
  writeRec(clamped, 2, { month: 3, day: 12, minute: 0, hour: 3, event: 0x03 });
  const fromClamped = orderRcvOut1812(clamped, new Date(2026, 3, 1));
  assert.deepEqual(
    fromClamped.map((r) => r.day),
    [10, 11],
  );
});

test('header byte b[2] = 0x99 is decoded as ordinary LE head byte (no 0x99 special case)', () => {
  // head = 0x9902, tail = 0x0002 -> tail < head clamps head to 2 (0-based newest = 1)
  const buf = makeBuf({ flags: 0x00, head: 0x9902, tail: 2 });
  assert.equal(buf[2], 0x99);
  writeRec(buf, 0, { month: 6, day: 1, minute: 15, hour: 14, event: 0x05 });
  writeRec(buf, 1, { month: 6, day: 2, minute: 25, hour: 15, event: 0x06 });
  const records = orderRcvOut1812(buf, new Date(2026, 6, 1));
  assert.deepEqual(
    records.map((r) => r.day),
    [1, 2],
  );

  // head = 0x9902, tail = 0x9902 -> capped to 499
  const capped = makeBuf({ flags: 0x00, head: 0x9902, tail: 0x9902 });
  assert.equal(capped[2], 0x99);
  writeRec(capped, 499, { month: 6, day: 9, minute: 0, hour: 0, event: 0x07 });
  const cappedRecs = orderRcvOut1812(capped, new Date(2026, 6, 1));
  assert.equal(cappedRecs.length, 1);
  assert.equal(must(cappedRecs[0]).day, 9);
});

test('all 60 event codes (0x00..0x34 and 0x64..0x6A) decode to real DKS1812.exe strings', () => {
  const actualCodes = Object.keys(EVENT_TABLE_1812)
    .map(Number)
    .sort((a, b) => a - b);
  assert.equal(actualCodes.length, 60);
  const expectedCodes = [
    ...Array.from({ length: 0x35 }, (_, i) => i),
    0x64,
    0x65,
    0x66,
    0x67,
    0x68,
    0x69,
    0x6a,
  ];
  assert.deepEqual(actualCodes, expectedCodes);

  // Representative spread: first, last, and every range boundary (verbatim from .data:0x006051c9).
  assert.deepEqual(EVENT_TABLE_1812[0x00], {
    eventType: 'Network',
    name: 'Unsuccessful',
    access: '',
  });
  assert.deepEqual(EVENT_TABLE_1812[0x08], { eventType: 'Network', name: 'Send Data', access: '' });
  assert.deepEqual(EVENT_TABLE_1812[0x09], {
    eventType: 'Modem',
    name: 'Unsuccessful',
    access: '',
  });
  assert.deepEqual(EVENT_TABLE_1812[0x0f], { eventType: 'Modem', name: 'Send Data', access: '' });
  assert.deepEqual(EVENT_TABLE_1812[0x10], {
    eventType: 'Relay Schedule',
    name: '',
    access: 'Release',
  });
  assert.deepEqual(EVENT_TABLE_1812[0x19], { eventType: 'Free Exit', name: '', access: '' });
  assert.deepEqual(EVENT_TABLE_1812[0x1a], { eventType: 'Card', name: '', access: 'Deny' });
  assert.deepEqual(EVENT_TABLE_1812[0x1e], { eventType: 'Access Code', name: '', access: 'Deny' });
  assert.deepEqual(EVENT_TABLE_1812[0x25], {
    eventType: 'Transmitter',
    name: '',
    access: 'Release',
  });
  assert.deepEqual(EVENT_TABLE_1812[0x26], { eventType: 'Directory', name: '', access: 'Admit' });
  assert.deepEqual(EVENT_TABLE_1812[0x27], { eventType: 'Directory', name: '', access: 'Deny' });
  assert.deepEqual(EVENT_TABLE_1812[0x28], { eventType: 'Push Call', name: '', access: 'Admit' });
  assert.deepEqual(EVENT_TABLE_1812[0x2d], {
    eventType: 'Push Call ',
    name: '',
    access: 'Do Not disturb',
  });
  assert.deepEqual(EVENT_TABLE_1812[0x33], {
    eventType: 'RS485',
    name: 'Additional Relay',
    access: 'On Line',
  });
  assert.deepEqual(EVENT_TABLE_1812[0x34], {
    eventType: 'RS485',
    name: 'Additional Relay',
    access: 'Off Line',
  });
  assert.deepEqual(EVENT_TABLE_1812[0x64], {
    eventType: 'Ethernet',
    name: 'Cable Unplugged',
    access: '',
  });
  assert.deepEqual(EVENT_TABLE_1812[0x6a], { eventType: 'Email Queue', name: 'Full', access: '' });

  for (const code of expectedCodes) {
    const single = Buffer.alloc(RCV_1812_HEADER_SIZE + RCV_1812_RECORD_SIZE, 0xff);
    single[0] = 0;
    single.writeUInt16LE(1, 1);
    single.writeUInt16LE(1, 3);
    writeRec(single, 0, {
      month: 4,
      day: 1,
      minute: 30,
      hour: 23,
      dirCode: 42,
      device: 123456,
      event: code,
    });
    const rec = must(orderRcvOut1812(single, new Date(2026, 4, 1))[0]);
    assert.equal(rec.codeType, code);
    const ev = decodeRcv1812Event(rec);
    const expected = must(EVENT_TABLE_1812[code]);
    assert.equal(ev.eventType, expected.eventType);
    assert.ok(
      ev.eventType.length > 0 && !ev.eventType.startsWith('Event 0x'),
      `code 0x${code.toString(16)} is placeholder`,
    );
    assert.equal(ev.name, expected.name);
    assert.equal(ev.access, expected.access);
    if (code === 0x26 || code === 0x27) {
      assert.equal(ev.lookup, 'directory');
      assert.equal(ev.number, '42');
    } else if (code >= 0x1e && code <= 0x21) {
      assert.equal(ev.lookup, 'entryCode');
      assert.equal(ev.number, '123456');
    } else if (code > 0x19 && code < 0x26) {
      assert.equal(ev.lookup, 'card');
      assert.equal(ev.number, '123456');
    } else {
      assert.equal(ev.lookup, null);
      assert.equal(ev.number, null);
    }
  }

  // Zero-padded lookup keys match working-copy keys (G-7)
  const paddedBuf = Buffer.alloc(RCV_1812_HEADER_SIZE + RCV_1812_RECORD_SIZE * 2, 0xff);
  paddedBuf[0] = 0;
  paddedBuf.writeUInt16LE(2, 1);
  paddedBuf.writeUInt16LE(2, 3);
  writeRec(paddedBuf, 0, {
    month: 4,
    day: 1,
    minute: 30,
    hour: 12,
    dirCode: 5,
    device: 0,
    event: 0x26,
  });
  writeRec(paddedBuf, 1, {
    month: 4,
    day: 1,
    minute: 31,
    hour: 12,
    dirCode: 0,
    device: 123,
    event: 0x1f,
  });
  const paddedRecs = orderRcvOut1812(paddedBuf, new Date(2026, 4, 1));
  const padded0 = must(paddedRecs[0]);
  const padded1 = must(paddedRecs[1]);
  assert.equal(decodeRcv1812Event(padded0).number, '05');
  assert.equal(padded0.code, '05');
  assert.equal(decodeRcv1812Event(padded1).number, '00123');
  assert.equal(padded1.code, '00123');

  // Out-of-range event code decodes as "Undefined Event!".
  const bad = Buffer.alloc(RCV_1812_RECORD_SIZE, 0);
  bad[0] = 4;
  bad[1] = 1;
  bad[9] = 0x50;
  assert.equal(decodeRcv1812Event({ raw: bad.toString('hex') }).eventType, 'Undefined Event!');
});

test('year rollover assigns year - 1 when month > currentMonth', () => {
  const buf = makeBuf({ flags: 0x00, head: 2, tail: 2 });
  writeRec(buf, 0, { month: 12, day: 31, minute: 59, hour: 23, event: 0x01 });
  writeRec(buf, 1, { month: 1, day: 2, minute: 5, hour: 6, event: 0x02 });
  // pulledAt = 2026-01-15 -> Dec is 2025, Jan is 2026
  const records = orderRcvOut1812(buf, new Date(2026, 0, 15));
  const decRec = must(records[0]);
  const janRec = must(records[1]);
  assert.equal(decRec.year, 2025);
  assert.equal(janRec.year, 2026);
  assert.equal(hasValidDate1812(decRec), true);
  assert.equal(hour241812(decRec), 23);
  assert.equal(formatTime1812(decRec), '23:59');
  assert.equal(formatTime1812(janRec), '06:05');
  assert.equal(recordTime1812(decRec), new Date(2025, 11, 31, 23, 59).getTime());
});

test('relay mask at +0x0A is MSB-first (0x80 -> [0], 0x01 -> [7]) and EmailSent uses byte[3] & 0x80', () => {
  const buf = makeBuf({ flags: 0x00, head: 3, tail: 3 });
  writeRec(buf, 0, {
    month: 8,
    day: 10,
    minute: 15,
    hour: 13,
    emailSent: true,
    event: 0x26,
    dirCode: 12,
    relays: 0x80,
  });
  writeRec(buf, 1, {
    month: 8,
    day: 10,
    minute: 16,
    hour: 14,
    emailSent: false,
    event: 0x20,
    device: 999,
    relays: 0x01,
  });
  writeRec(buf, 2, {
    month: 8,
    day: 10,
    minute: 17,
    hour: 15,
    emailSent: false,
    event: 0x06,
    relays: 0x80,
  });
  const [r0, r1, r2] = orderRcvOut1812(buf, new Date(2026, 8, 1));
  assertDefined(r0);
  assertDefined(r1);
  assertDefined(r2);

  assert.deepEqual(decodeRcv1812RelayNumbers(r0), [0]);
  assert.deepEqual(decodeRcv1812RelayNumbers(r1), [7]);
  assert.equal(decodeRcv1812Event(r0, { 0: 'Main Gate' }).relay, 'Main Gate');
  assert.equal(decodeRcv1812Event(r1).relay, 'Relay 7');
  assert.equal(decodeRcv1812Event(r2).relay, ''); // Network Receive Transactions does not show relays
  assert.equal(isEmailSent1812(r0), true);
  assert.equal(isEmailSent1812(r1), false);
  assert.equal(r0.eventFlags, 1);
  assert.equal(r1.eventFlags, 0);
  assert.equal(footageApplies(decodeRcv1812Event(r0)), true);
  for (const eventType of [
    'Network',
    'Modem',
    'Relay Schedule',
    'RS485',
    'Ethernet',
    'LAN Down',
    'LAN Up',
    'DNS Unresolved',
    'DNS Resolved',
    'Email Queue',
  ]) {
    assert.equal(
      footageApplies({ eventType, access: '' }),
      false,
      `expected ${eventType} to skip footage`,
    );
  }
});

test('minuteRawPrefix1812 emits lowercase hex2(month)+hex2(day)+hex2(minute)', () => {
  assert.equal(minuteRawPrefix1812({ month: 12, day: 15, minute: 10 }), '0c0f0a');
  assert.equal(minuteRawPrefix1812({ month: 1, day: 5, minute: 9 }), '010509');
});

test('overlap merge where only +0x0B..+0x0C padding differ shares identical dedup key', () => {
  const bufA = makeBuf({ flags: 0x00, head: 1, tail: 1 });
  const bufB = makeBuf({ flags: 0x00, head: 1, tail: 1 });
  writeRec(bufA, 0, {
    month: 10,
    day: 11,
    minute: 12,
    hour: 13,
    event: 0x1a,
    device: 54321,
    relays: 0x40,
    pad0: 0xaa,
    pad1: 0xbb,
  });
  writeRec(bufB, 0, {
    month: 10,
    day: 11,
    minute: 12,
    hour: 13,
    event: 0x1a,
    device: 54321,
    relays: 0x40,
    pad0: 0x11,
    pad1: 0x22,
  });

  const rawA = bufA
    .subarray(RCV_1812_HEADER_SIZE, RCV_1812_HEADER_SIZE + RCV_1812_RECORD_SIZE)
    .toString('hex');
  const rawB = bufB
    .subarray(RCV_1812_HEADER_SIZE, RCV_1812_HEADER_SIZE + RCV_1812_RECORD_SIZE)
    .toString('hex');
  assert.notEqual(rawA, rawB);
  assert.equal(dedupKey1812(rawA), dedupKey1812(rawB));
  assert.equal(dedupKey1812(rawA).length, 22);
  assert.equal(normalizeRaw1812(rawA), normalizeRaw1812(rawB));
  assert.ok(normalizeRaw1812(rawA).endsWith('0000'));

  const [recA] = orderRcvOut1812(bufA, new Date(2026, 10, 1));
  const [recB] = orderRcvOut1812(bufB, new Date(2026, 10, 1));
  assert.equal(must(recA).raw, must(recB).raw);
  assert.equal(parseRcv1812Raw(rawA, 2026).raw, parseRcv1812Raw(rawB, 2026).raw);

  // Simulate mergeTransactions overlap comparison with dedupKey1812.
  const tailKeys = [dedupKey1812(rawA)];
  const pulledKeys = [dedupKey1812(rawB)];
  let kept = 0;
  for (let i = 0; i < tailKeys.length && !kept; i++) {
    const len = tailKeys.length - i;
    let j = 0;
    while (j < len && tailKeys[i + j] === pulledKeys[j]) j++;
    if (j === len) kept = len;
  }
  assert.equal(kept, 1);
});
