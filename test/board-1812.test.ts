// Run with: node --test test/board-1812.test.ts
// Hand-built byte vectors written at BITMAP-1812.md disassembly offsets verifying the data1812.bin core codec,
// primitives, gap preservation, TalkTime, inverted flags, CellPass, Master Code, and round-trip/rebuild helpers.
import test from 'node:test';
import assert from 'node:assert/strict';
import { must } from './helpers/assert.ts';
import {
  ACCOUNT_NAME_OFFSET,
  ACCOUNT_NAME_SIZE,
  ACTIVE_FC_OFFSET,
  ALLOW_TT_OFFSET,
  CALLER_ID_ENABLED_OFFSET,
  CALL_FORWARD_OFFSET,
  CELL_PASS_BOARD,
  CELL_PASS_PLAIN,
  CONFIGURE_TBL_OFFSET,
  DATA1812_BLOCK_COUNT,
  DATA1812_BLOCK_SIZE,
  DATA1812_SIZE,
  DEV_NOTIFY_OFFSET,
  DSL_PASSWORD_OFFSET,
  DSL_PASSWORD_SIZE,
  EMAIL_DNS1_OFFSET,
  EMAIL_SMTP_PORT_OFFSET,
  EXPANSION_RELAY_COUNT_OFFSET,
  GMT_OFFSET_OFFSET,
  INTERCOM_MODE_OFFSET,
  MASTER_CODE_OFFSET,
  PASSWORD_OFFSET,
  PASSWORD_SIZE,
  RAND_STAMP_OFFSET,
  RELAYS_OFFSET,
  RELAY_COUNT,
  RELAY_STRIDE,
  RESIDENTS_OFFSET,
  RESIDENT_DEV_TYPE_OFF,
  RESIDENT_DEVICE_OFF,
  RESIDENT_DIR_CODE_OFF,
  RESIDENT_NAME_SIZE,
  RESIDENT_PAD_OFF,
  RESIDENT_PHONE_OFF,
  RESIDENT_PHONE_SIZE,
  RESIDENT_SLOT_COUNT,
  RESIDENT_STRIDE,
  RESIDENT_TZ_MORH_OFF,
  SLAVE_MODE_OFFSET,
  TALK_TIME_OFFSET,
  TIME_ZONES_OFFSET,
  TROUBLESHOOTING_OFFSET,
  TX_NOTIFY_OFFSET,
  VERIFY_IGNORE_1812,
  applyExtraBytes1812,
  blankData1812,
  blockMap1812,
  checkRebuild1812,
  checkRoundTrip1812,
  coveredOffsets1812,
  decode1812RelayBytes,
  decodeBool1812,
  decodeCellPass1812,
  decodeDayMask1812,
  decodeDevType1812,
  decodeInvertedBool1812,
  decodeMasterCode1812,
  decodeRelayMask1812,
  decodeTalkTime1812,
  decodeTroubleshooting1812,
  decodeTzMorh1812,
  diffBuffers1812,
  encodeBool1812,
  encodeCellPass1812,
  encodeDayMask1812,
  encodeDevType1812,
  encodeInvertedBool1812,
  encodeMasterCode1812,
  encodeRelayMask1812,
  encodeTalkTime1812,
  encodeTzMorh1812,
  extraBytes1812,
  formatDeviceNumber1812,
  formatRelayMask1812,
  parseDeviceNumber1812,
  parseRelayMask1812,
  readAscii1812,
  readIpv41812,
  readTime1812,
  readTimeRange1812,
  readUint24LE,
  slotOffset1812,
  validateTimeZones1812,
  writeAscii1812,
  writeIpv41812,
  writeTime1812,
  writeTimeRange1812,
  writeUint24LE,
} from '../src/board-1812.ts';

// Builds a synthetic hand-placed data1812.bin with non-0xFF bytes in every unmapped gap and padding range.
function handBuiltVector(): Buffer {
  const buf = blankData1812();
  // Master code 0x0007 LE at 0x0000
  buf[MASTER_CODE_OFFSET] = 0x07;
  buf[MASTER_CODE_OFFSET + 1] = 0x00;
  // Unmapped send-padding 0x0002..0x0005 ("  42")
  buf[RAND_STAMP_OFFSET] = 0x20;
  buf[RAND_STAMP_OFFSET + 1] = 0x20;
  buf[RAND_STAMP_OFFSET + 2] = 0x34;
  buf[RAND_STAMP_OFFSET + 3] = 0x32;
  // ConfigureTbl 0x0006..0x000A
  buf[CONFIGURE_TBL_OFFSET] = 2;
  buf[CONFIGURE_TBL_OFFSET + 1] = 1;
  buf[CONFIGURE_TBL_OFFSET + 2] = 0x41; // 'A'
  buf[CONFIGURE_TBL_OFFSET + 3] = 3;
  buf[CONFIGURE_TBL_OFFSET + 4] = 0x42; // 'B'
  // Inverted flags
  buf[INTERCOM_MODE_OFFSET] = 0x00; // Yes
  buf[SLAVE_MODE_OFFSET] = 0x01; // No
  // Unmapped gaps with arbitrary non-0xFF bytes
  buf[0x0049] = 0x11;
  buf[0x00a0] = 0x22;
  buf[0x010f] = 0x33;
  buf[0x0239] = 0x44;
  buf[0x023a] = 0x55;
  buf[0x0270] = 0x66;
  buf[0x02d0] = 0x77;
  buf[0x17d2] = 0x88;
  buf[0x17d3] = 0x99;
  buf[0x17e9] = 0xaa;
  buf[0x17ff] = 0xbb;
  // Troubleshooting tail at 0x17D4..0x17E8 (IPv4s, BE16 port, inverted MultipleSystem, reversed MAC)
  buf.set([10, 20, 30, 40], TROUBLESHOOTING_OFFSET);
  buf.set([10, 20, 30, 1], TROUBLESHOOTING_OFFSET + 4);
  buf.set([255, 255, 255, 0], TROUBLESHOOTING_OFFSET + 8);
  buf[TROUBLESHOOTING_OFFSET + 12] = 0x05; // 1500 BE (0x05DC)
  buf[TROUBLESHOOTING_OFFSET + 13] = 0xdc;
  buf[TROUBLESHOOTING_OFFSET + 14] = 0x00; // MultipleSystem = Yes (inverted)
  // Reversed MAC bytes for 02:11:22:33:44:55
  buf.set([0x55, 0x44, 0x33, 0x22, 0x11, 0x02], TROUBLESHOOTING_OFFSET + 15);
  // Resident slot 0 & slot 99 padding (+0x29..+0x2A)
  const slot0 = RESIDENTS_OFFSET;
  buf[slot0 + RESIDENT_PAD_OFF] = 0xde;
  buf[slot0 + RESIDENT_PAD_OFF + 1] = 0xad;
  const slot99 = RESIDENTS_OFFSET + 99 * RESIDENT_STRIDE;
  buf[slot99 + RESIDENT_PAD_OFF] = 0xbe;
  buf[slot99 + RESIDENT_PAD_OFF + 1] = 0xef;
  // CellPass literal at 0x17AF
  Buffer.from(CELL_PASS_BOARD, 'latin1').copy(buf, DSL_PASSWORD_OFFSET);
  // Relay count, Account Name, DNS1, SMTP port
  buf[EXPANSION_RELAY_COUNT_OFFSET] = 4;
  Buffer.from('Main Gate\0\0\0\0\0\0', 'latin1').copy(buf, ACCOUNT_NAME_OFFSET);
  buf.set([192, 0, 2, 53], EMAIL_DNS1_OFFSET);
  buf[EMAIL_SMTP_PORT_OFFSET] = 0x19; // 25 LE
  buf[EMAIL_SMTP_PORT_OFFSET + 1] = 0x00;
  // Resident slot 0 hand-built
  Buffer.from('Alex Sample\0\0\0\0', 'latin1').copy(buf, slot0);
  buf[slot0 + RESIDENT_DIR_CODE_OFF] = 1;
  Buffer.from('5550101', 'latin1').copy(buf, slot0 + RESIDENT_PHONE_OFF);
  buf.fill(0x00, slot0 + RESIDENT_PHONE_OFF + 7, slot0 + RESIDENT_PHONE_OFF + RESIDENT_PHONE_SIZE);
  buf[slot0 + RESIDENT_DEV_TYPE_OFF] = 2; // access_code
  buf[slot0 + RESIDENT_DEVICE_OFF] = 0x7b; // 123 (0x00007B)
  buf[slot0 + RESIDENT_DEVICE_OFF + 1] = 0x00;
  buf[slot0 + RESIDENT_DEVICE_OFF + 2] = 0x00;
  buf[slot0 + RESIDENT_TZ_MORH_OFF] = 0x82; // T1 + Hold
  return buf;
}

test('image geometry and slot offsets match BITMAP-1812.md', () => {
  assert.equal(DATA1812_SIZE, 6144);
  assert.equal(DATA1812_BLOCK_SIZE * DATA1812_BLOCK_COUNT, DATA1812_SIZE);
  assert.equal(slotOffset1812(0), 0x06c1);
  assert.equal(slotOffset1812(49), 0x06c1 + 49 * 0x2b);
  assert.equal(slotOffset1812(50), 0x0f27);
  assert.equal(slotOffset1812(99), 0x178c - 0x2a);
  assert.equal(RELAYS_OFFSET + RELAY_COUNT * RELAY_STRIDE, 0x01b0);
  assert.equal(RESIDENTS_OFFSET + RESIDENT_SLOT_COUNT * RESIDENT_STRIDE, GMT_OFFSET_OFFSET);
  assert.throws(() => slotOffset1812(-1));
  assert.throws(() => slotOffset1812(100));
});

test('Master Code 0x0007 decodes to "0007" and round-trips uint16 LE', () => {
  const buf = blankData1812();
  buf[0] = 0x07;
  buf[1] = 0x00;
  assert.equal(decodeMasterCode1812(buf), '0007');
  encodeMasterCode1812(buf, '12345');
  assert.equal(buf.readUInt16LE(0), 12345);
  assert.equal(decodeMasterCode1812(buf), '12345');
  assert.throws(() => encodeMasterCode1812(buf, '65536'));
  assert.throws(() => encodeMasterCode1812(buf, '12ab'));
});

test('TalkTime edges (0:10, 0:49, 0:50, 0:59, 1:00, 4:15) encode true wire seconds 10..255', () => {
  for (const [min, sec, expected, text] of [
    [0, 10, 10, '0:10'],
    [0, 49, 49, '0:49'],
    [0, 50, 50, '0:50'],
    [0, 59, 59, '0:59'],
    [1, 0, 60, '1:00'],
    [4, 15, 255, '4:15'],
  ] as const) {
    assert.equal(encodeTalkTime1812(min, sec), expected);
    assert.equal(decodeTalkTime1812(expected).text, text);
  }
  assert.throws(
    () => encodeTalkTime1812(0, 9),
    (err: { status?: number }) => err.status === 400,
  );
  assert.throws(
    () => encodeTalkTime1812(4, 16),
    (err: { status?: number }) => err.status === 400,
  );
  assert.throws(
    () => encodeTalkTime1812(5, 0),
    (err: { status?: number }) => err.status === 400,
  );
  const buf = blankData1812();
  buf[TALK_TIME_OFFSET] = 0x3c;
  assert.equal(decodeTalkTime1812(buf[TALK_TIME_OFFSET]).totalSeconds, 60);
});

test('inverted flags and standard booleans', () => {
  const buf = handBuiltVector();
  assert.equal(decodeInvertedBool1812(must(buf[INTERCOM_MODE_OFFSET])), true);
  assert.equal(decodeInvertedBool1812(must(buf[SLAVE_MODE_OFFSET])), false);
  assert.equal(encodeInvertedBool1812(true), 0);
  assert.equal(encodeInvertedBool1812(false), 1);
  assert.equal(decodeBool1812(0), false);
  assert.equal(decodeBool1812(1), true);
  assert.equal(encodeBool1812(true), 1);
  assert.equal(encodeBool1812(false), 0);
  buf[ALLOW_TT_OFFSET] = 0;
  assert.equal(decodeBool1812(buf[ALLOW_TT_OFFSET]), false);
});

test('CellPass <-> ZbnAe2319eCCks&B mapping at 0x17AF', () => {
  const buf = handBuiltVector();
  const raw = readAscii1812(buf, DSL_PASSWORD_OFFSET, DSL_PASSWORD_SIZE);
  assert.equal(raw, CELL_PASS_BOARD);
  assert.equal(decodeCellPass1812(raw), CELL_PASS_PLAIN);
  assert.equal(encodeCellPass1812(CELL_PASS_PLAIN), CELL_PASS_BOARD);
  assert.equal(decodeCellPass1812('other-pass'), 'other-pass');
  assert.equal(encodeCellPass1812('other-pass'), 'other-pass');
});

test('ASCII, IPv4, [min, hr24] time, and uint24 LE primitives including empty sentinels', () => {
  const buf = blankData1812();
  assert.equal(readAscii1812(buf, 0x0110, 15), '');
  writeAscii1812(buf, 0x0110, 15, 'Front Door');
  assert.equal(readAscii1812(buf, 0x0110, 15), 'Front Door');
  assert.equal(buf[0x0110 + 10], 0x00);

  assert.equal(readIpv41812(buf, EMAIL_DNS1_OFFSET), '');
  writeIpv41812(buf, EMAIL_DNS1_OFFSET, '198.51.100.7');
  assert.deepEqual([...buf.subarray(EMAIL_DNS1_OFFSET, EMAIL_DNS1_OFFSET + 4)], [198, 51, 100, 7]);
  assert.equal(readIpv41812(buf, EMAIL_DNS1_OFFSET), '198.51.100.7');
  writeIpv41812(buf, EMAIL_DNS1_OFFSET, '');
  assert.equal(readIpv41812(buf, EMAIL_DNS1_OFFSET), '');
  assert.throws(() => writeIpv41812(buf, EMAIL_DNS1_OFFSET, '999.0.0.1'));

  assert.equal(readTime1812(buf, TIME_ZONES_OFFSET + 1), '');
  writeTime1812(buf, TIME_ZONES_OFFSET + 1, '18:30');
  assert.equal(buf[TIME_ZONES_OFFSET + 1], 30); // minute first
  assert.equal(buf[TIME_ZONES_OFFSET + 2], 18); // hour24 second
  assert.equal(readTime1812(buf, TIME_ZONES_OFFSET + 1), '18:30');
  writeTimeRange1812(buf, TIME_ZONES_OFFSET + 1, TIME_ZONES_OFFSET + 3, '06:00-18:30');
  assert.equal(readTimeRange1812(buf, TIME_ZONES_OFFSET + 1, TIME_ZONES_OFFSET + 3), '06:00-18:30');
  writeTimeRange1812(buf, TIME_ZONES_OFFSET + 1, TIME_ZONES_OFFSET + 3, '');
  assert.equal(buf[TIME_ZONES_OFFSET + 1], 0xff);
  assert.equal(buf[TIME_ZONES_OFFSET + 2], 0xff);
  assert.equal(readTimeRange1812(buf, TIME_ZONES_OFFSET + 1, TIME_ZONES_OFFSET + 3), '');

  const devOff = RESIDENTS_OFFSET + RESIDENT_DEVICE_OFF;
  assert.equal(readUint24LE(buf, devOff), null);
  writeUint24LE(buf, devOff, 0x00007b);
  assert.deepEqual([...buf.subarray(devOff, devOff + 3)], [0x7b, 0x00, 0x00]);
  assert.equal(readUint24LE(buf, devOff), 123);
  assert.equal(formatDeviceNumber1812('access_code', 123), '00123');
  assert.equal(formatDeviceNumber1812('card', 123), '123');
  assert.equal(parseDeviceNumber1812('card', '65535'), 65535);
  assert.throws(() => parseDeviceNumber1812('card', '65536'));
  assert.equal(parseDeviceNumber1812('access_code', '16777214'), 16777214);
  assert.throws(() => parseDeviceNumber1812('access_code', '16777215'));
  writeUint24LE(buf, devOff, null);
  assert.deepEqual([...buf.subarray(devOff, devOff + 3)], [0xff, 0xff, 0xff]);
  assert.equal(readUint24LE(buf, devOff), null);
  assert.equal(decodeDevType1812(0xff), '');
  assert.equal(encodeDevType1812(''), 0xff);
  assert.equal(decodeDevType1812(2), 'access_code');
  assert.equal(encodeDevType1812('transmitter'), 1);
});

test('MSB-first Day+Hol and relay masks, shared relay byte decoder, and LSB-first T0..T6/MorH', () => {
  // -MTWTF- with Hol bit = 0x40|0x20|0x10|0x08|0x04|0x01 = 0x7D
  assert.equal(encodeDayMask1812('-MTWTF-', true), 0x7d);
  assert.deepEqual(decodeDayMask1812(0x7d), { days: '-MTWTF-', holiday: true });
  assert.equal(encodeDayMask1812('S-----S', false), 0x82);
  assert.deepEqual(decodeDayMask1812(0x82), { days: 'S-----S', holiday: false });

  assert.deepEqual(decodeRelayMask1812(0x80), [0]);
  assert.deepEqual(decodeRelayMask1812(0x01), [7]);
  assert.equal(encodeRelayMask1812([0, 2, 5]), 0xa4);
  assert.equal(formatRelayMask1812(0xa4), '0,2,5');
  assert.equal(parseRelayMask1812('0,2,5'), 0xa4);
  assert.equal(parseRelayMask1812(''), 0);

  const relays = decode1812RelayBytes(0x80, 0x20, 4, { '0': 'Main', '2': 'South' });
  assert.deepEqual(relays[0], { relay: 0, code: '1', state: 'On', name: 'Main' });
  assert.deepEqual(relays[1], { relay: 1, code: '0', state: 'Off', name: '' });
  assert.deepEqual(relays[2], { relay: 2, code: '2', state: 'Unknown', name: 'South' });
  assert.deepEqual(relays[3], { relay: 3, code: '0', state: 'Off', name: '' });

  assert.deepEqual(decodeTzMorh1812(0x82), { timeZones: [1], relayMode: 'hold' });
  assert.equal(encodeTzMorh1812([1, 2], 'momentary'), 0x06);
  assert.equal(encodeTzMorh1812([0], 'hold'), 0x81);
  assert.ok(validateTimeZones1812([0, 1]));
  assert.ok(validateTimeZones1812([1, 3]));
  assert.equal(validateTimeZones1812([3, 5, 6]), null);
});

test('21-byte Troubleshooting tail decodes from hand-built offsets', () => {
  const buf = handBuiltVector();
  assert.deepEqual(decodeTroubleshooting1812(buf), {
    ipAddress: '10.20.30.40',
    gatewayAddress: '10.20.30.1',
    mask: '255.255.255.0',
    portNumber: 1500,
    multipleSystem: true,
    macAddress: '02:11:22:33:44:55',
  });
  assert.equal(readAscii1812(buf, RESIDENTS_OFFSET, RESIDENT_NAME_SIZE), 'Alex Sample');
  assert.equal(buf[RESIDENTS_OFFSET + RESIDENT_DIR_CODE_OFF], 1);
  assert.equal(readAscii1812(buf, ACCOUNT_NAME_OFFSET, ACCOUNT_NAME_SIZE), 'Main Gate');
});

test('coveredOffsets1812 and extraBytes1812 preserve every unmapped gap and slot padding byte', () => {
  const buf = handBuiltVector();
  const covered = coveredOffsets1812();
  // Unmapped regions and read-only board bytes (0x0041 TCPSupport, 0x17C0 RebootRequired) stay uncovered
  for (const offset of [
    0x0002, 0x0005, 0x0006, 0x000a, 0x0041, 0x0049, 0x010f, 0x0239, 0x023a, 0x0270, 0x02d0, 0x17c0,
    0x17d2, 0x17d4, 0x17e8, 0x17ff,
  ]) {
    assert.equal(covered[offset], 0, `expected offset 0x${offset.toString(16)} uncovered`);
  }
  // Empty resident slot with DirCode=0x00 and stale name bytes stays uncovered when buf is passed (G-3)
  const withEmptyStale = Buffer.from(buf);
  const slot5 = RESIDENTS_OFFSET + 5 * RESIDENT_STRIDE;
  withEmptyStale[slot5] = 0x41; // stale 'A'
  withEmptyStale[slot5 + RESIDENT_DIR_CODE_OFF] = 0x00;
  withEmptyStale[slot5 + 0x24] = 0xff; // empty DevType
  const coveredWithBuf = coveredOffsets1812(withEmptyStale);
  assert.equal(coveredWithBuf[slot5], 0);
  assert.equal(coveredWithBuf[slot5 + RESIDENT_DIR_CODE_OFF], 0);
  assert.equal(covered[RESIDENTS_OFFSET + RESIDENT_PAD_OFF], 0);
  assert.equal(covered[RESIDENTS_OFFSET + 99 * RESIDENT_STRIDE + RESIDENT_PAD_OFF + 1], 0);
  // Covered regions are marked
  for (const offset of [
    MASTER_CODE_OFFSET,
    INTERCOM_MODE_OFFSET,
    PASSWORD_OFFSET,
    PASSWORD_OFFSET + PASSWORD_SIZE - 1,
    ACTIVE_FC_OFFSET,
    RELAYS_OFFSET,
    TX_NOTIFY_OFFSET,
    DEV_NOTIFY_OFFSET,
    CALL_FORWARD_OFFSET,
    RESIDENTS_OFFSET,
    DSL_PASSWORD_OFFSET,
    CALLER_ID_ENABLED_OFFSET,
  ]) {
    assert.equal(covered[offset], 1, `expected offset 0x${offset.toString(16)} covered`);
  }

  const extra = extraBytes1812(buf);
  assert.equal(extra['0049'], '11');
  assert.equal(extra['0239'], '4455');
  assert.equal(extra['0270'], '66');
  assert.equal(extra['17ff'], 'bb');

  const rt = checkRoundTrip1812(buf, (scrambled) => {
    const out = Buffer.from(scrambled);
    for (let i = 0; i < DATA1812_SIZE; i++) {
      if (covered[i] !== 0) out[i] = must(buf[i]);
    }
    return out;
  });
  assert.deepEqual(rt, { ok: true, bytes: 0, offsets: [] });

  const rb = checkRebuild1812(buf, (blank) => {
    const out = Buffer.from(blank);
    applyExtraBytes1812(out, extra);
    for (let i = 0; i < DATA1812_SIZE; i++) {
      if (covered[i] !== 0) out[i] = must(buf[i]);
    }
    return out;
  });
  assert.deepEqual(rb, { ok: true, bytes: 0, offsets: [] });
});

test('diffBuffers1812 honors VERIFY_IGNORE_1812 and blockMap1812 flags dirty 64-B blocks', () => {
  const base = handBuiltVector();
  const modified = Buffer.from(base);
  // Change inside opcode-0x19 diagnostic tail is ignored when VERIFY_IGNORE_1812 is passed
  modified[TROUBLESHOOTING_OFFSET] = 99;
  assert.equal(diffBuffers1812(base, modified).ok, false);
  assert.equal(diffBuffers1812(base, modified, VERIFY_IGNORE_1812).ok, true);

  // Change in block 0 and block 95 flags exactly [0, 95]
  const sent = Buffer.from(base);
  sent[TALK_TIME_OFFSET] = 0x55;
  sent[TROUBLESHOOTING_OFFSET] = 99;
  const map = blockMap1812(base, sent);
  assert.equal(map.length, DATA1812_BLOCK_COUNT);
  const dirty = [...map].map((flag, i) => (flag !== 0 ? i : -1)).filter((i) => i >= 0);
  assert.deepEqual(dirty, [0, 95]);
});
