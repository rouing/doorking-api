import assert from 'node:assert/strict';
import { must } from './helpers/assert.ts';
import test from 'node:test';
import {
  ACCOUNT_NAME_OFFSET,
  ALLOW_TT_OFFSET,
  blankData1812,
  CALL_FORWARD_BEGIN_OFFSET,
  CALL_FORWARD_DAYS_OFFSET,
  CALL_FORWARD_END_OFFSET,
  CALL_FORWARD_NAME_OFFSET,
  CALL_FORWARD_NUMBER_OFFSET,
  CALL_FORWARD_OFFSET,
  CALLER_ID_ENABLED_OFFSET,
  CALLER_ID_NUMBER_OFFSET,
  CALLER_ID_TEXT_OFFSET,
  CELL_PASS_BOARD,
  CONFIGURE_TBL_OFFSET,
  DATA1812_FILE,
  DEV_NOTIFY_OFFSET,
  DND_BEGIN_OFFSET,
  DND_DAYS_OFFSET,
  DND_END_OFFSET,
  DND_OFFSET,
  DOUBLE_RING_OFFSET,
  DSL_PASSWORD_OFFSET,
  DSL_USER_ID_OFFSET,
  EMAIL_ADDRESS_OFFSET,
  EMAIL_AUTH_OFFSET,
  EMAIL_DNS1_OFFSET,
  EMAIL_DSBL_OFFSET,
  EMAIL_NAME_OFFSET,
  EMAIL_SMTP_OFFSET,
  EMAIL_SMTP_PORT_OFFSET,
  EXPANSION_RELAY_COUNT_OFFSET,
  FACILITY_CODE_OFFSET,
  FLASH_CODES_OFFSET,
  GMT_OFFSET_OFFSET,
  HANG_UP_OFFSET,
  HOLD_OPEN_OFFSET,
  HOLIDAYS_OFFSET,
  INTERCOM_MODE_OFFSET,
  MASTER_CODE_OFFSET,
  NUMBER_RINGS_OFFSET,
  PASSWORD_OFFSET,
  RELAY_STRIDE,
  RELAY_TONE_NONE,
  RELAYS_OFFSET,
  SLAVE_MODE_OFFSET,
  STRIKE_TIME_MIN_OFFSET,
  STRIKE_TIME_TRIES_OFFSET,
  SYSTEM_ATT_NUM_OFFSET,
  TALK_TIME_OFFSET,
  TCP_SUPPORT_OFFSET,
  TIME_ZONES_OFFSET,
  TROUBLESHOOTING_OFFSET,
  TX_NOTIFY_OFFSET,
} from '../src/board-1812.ts';
import {
  applySettings1812,
  decodeSettings1812,
  decodeWorkingSettings1812,
  RELAY_NAME_KEYS_1812,
  SECRET_SETTING_KEYS_1812,
  SETTING_GROUPS_1812,
  settingFields1812,
  settingMetadataByKey1812,
} from '../src/settings-1812.ts';
import type { GateSetting } from '../src/gate-settings.ts';
import type { BoardInfo } from '../src/types.ts';

function writeAscii(buf: Buffer, offset: number, size: number, value: string): void {
  buf.fill(0, offset, offset + size);
  Buffer.from(value, 'latin1').copy(buf, offset, 0, Math.min(value.length, size));
}

function makeFixture(): Buffer {
  const buf = blankData1812();

  // Unmapped gap sentinels (must remain verbatim across every edit)
  buf[0x0002] = 0x20;
  buf[0x0003] = 0x20;
  buf[0x0004] = 0x31;
  buf[0x0005] = 0x32;
  buf[0x0049] = 0x5a;
  buf[0x010f] = 0xa5;
  buf[0x0239] = 0xde;
  buf[0x023a] = 0xad;
  buf[0x0270] = 0xbe;
  buf[0x02d0] = 0xef;
  buf[0x17d2] = 0x42;
  buf[0x17ff] = 0x99;

  // General
  buf.writeUInt16LE(7, MASTER_CODE_OFFSET);
  buf[CONFIGURE_TBL_OFFSET] = 2;
  buf[CONFIGURE_TBL_OFFSET + 1] = 14;
  buf[DOUBLE_RING_OFFSET] = 1;
  buf[ALLOW_TT_OFFSET] = 1;
  buf[TALK_TIME_OFFSET] = 60; // 1:00
  buf[NUMBER_RINGS_OFFSET] = 4;
  buf[HANG_UP_OFFSET] = 3;
  buf[SYSTEM_ATT_NUM_OFFSET] = 5;
  buf[INTERCOM_MODE_OFFSET] = 0; // inverted -> Yes
  buf[TCP_SUPPORT_OFFSET] = 1; // TCP (read-only)
  writeAscii(buf, PASSWORD_OFFSET, 6, 'Ab12Cd');
  buf[STRIKE_TIME_TRIES_OFFSET] = 3;
  buf[SLAVE_MODE_OFFSET] = 1; // inverted -> No
  buf[STRIKE_TIME_MIN_OFFSET] = 2;
  writeAscii(buf, CALLER_ID_NUMBER_OFFSET, 10, '5550100100');
  writeAscii(buf, CALLER_ID_TEXT_OFFSET, 15, 'Main Gate');
  buf[CALLER_ID_ENABLED_OFFSET] = 1;
  writeAscii(buf, ACCOUNT_NAME_OFFSET, 15, 'Synthetic Site');

  // Relays 0..7 + expansion count
  buf[EXPANSION_RELAY_COUNT_OFFSET] = 2; // active relays 0..3
  for (let i = 0; i < 8; i++) {
    const base = RELAYS_OFFSET + i * RELAY_STRIDE;
    writeAscii(buf, base, 15, `Gate Relay ${i}`);
    buf[base + 0x0f] = 5 + i;
    buf[base + 0x10] = i === 0 ? 1 : RELAY_TONE_NONE;
    buf[base + 0x11] = i === 0 ? 2 : RELAY_TONE_NONE;
    buf[base + 0x12] = i === 0 ? 3 : RELAY_TONE_NONE;
    buf[base + 0x13] = i === 0 ? 4 : RELAY_TONE_NONE;
  }

  // Time Zone 1: Active, 06:00-18:30, -MTWTF- + Hol, relays 0,2
  buf[TIME_ZONES_OFFSET] = 1;
  buf[TIME_ZONES_OFFSET + 1] = 0;
  buf[TIME_ZONES_OFFSET + 2] = 6;
  buf[TIME_ZONES_OFFSET + 3] = 30;
  buf[TIME_ZONES_OFFSET + 4] = 18;
  buf[TIME_ZONES_OFFSET + 5] = 0x7c | 0x01; // Mon..Fri + Holiday
  buf[TIME_ZONES_OFFSET + 6] = 0x80 | 0x20; // relays 0 and 2

  // Hold Open 1: Active, 08:00-17:00, SM----- no Hol, relay 1
  buf[HOLD_OPEN_OFFSET] = 1;
  buf[HOLD_OPEN_OFFSET + 1] = 0;
  buf[HOLD_OPEN_OFFSET + 2] = 8;
  buf[HOLD_OPEN_OFFSET + 3] = 0;
  buf[HOLD_OPEN_OFFSET + 4] = 17;
  buf[HOLD_OPEN_OFFSET + 5] = 0xc0; // Sun, Mon
  buf[HOLD_OPEN_OFFSET + 6] = 0x40; // relay 1

  // Call Forward
  buf[CALL_FORWARD_OFFSET] = 2;
  writeAscii(buf, CALL_FORWARD_NAME_OFFSET, 15, 'After Hours');
  writeAscii(buf, CALL_FORWARD_NUMBER_OFFSET, 20, '5550199999');
  buf[CALL_FORWARD_BEGIN_OFFSET] = 0;
  buf[CALL_FORWARD_BEGIN_OFFSET + 1] = 20;
  buf[CALL_FORWARD_END_OFFSET] = 0;
  buf[CALL_FORWARD_END_OFFSET + 1] = 6;
  buf[CALL_FORWARD_DAYS_OFFSET] = 0x82; // Sun, Sat

  // Do Not Disturb
  buf[DND_OFFSET] = 1;
  buf[DND_BEGIN_OFFSET] = 0;
  buf[DND_BEGIN_OFFSET + 1] = 22;
  buf[DND_END_OFFSET] = 30;
  buf[DND_END_OFFSET + 1] = 6;
  buf[DND_DAYS_OFFSET] = 0xff ^ 0x01; // all days, no Hol

  // Holiday 1: 12-25 year 26
  writeAscii(buf, HOLIDAYS_OFFSET, 15, 'Winter Day');
  buf[HOLIDAYS_OFFSET + 0x0f] = 12;
  buf[HOLIDAYS_OFFSET + 0x10] = 25;
  buf[HOLIDAYS_OFFSET + 0x11] = 26;

  // Facility Code 1
  buf.writeUInt16LE(1234, FACILITY_CODE_OFFSET);

  // Flash Code 1: 01-01 to 01-31, card:12345, hold, T1,T2
  writeAscii(buf, FLASH_CODES_OFFSET, 15, 'Contractor');
  buf[FLASH_CODES_OFFSET + 0x0f] = 1;
  buf[FLASH_CODES_OFFSET + 0x10] = 1;
  buf[FLASH_CODES_OFFSET + 0x11] = 1;
  buf[FLASH_CODES_OFFSET + 0x12] = 31;
  buf[FLASH_CODES_OFFSET + 0x13] = 0; // card
  buf[FLASH_CODES_OFFSET + 0x14] = 12345 & 0xff;
  buf[FLASH_CODES_OFFSET + 0x15] = (12345 >> 8) & 0xff;
  buf[FLASH_CODES_OFFSET + 0x16] = (12345 >> 16) & 0xff;
  buf[FLASH_CODES_OFFSET + 0x17] = 0x80 | (1 << 1) | (1 << 2);

  // Board Email
  writeAscii(buf, EMAIL_NAME_OFFSET, 32, 'Gate Mailer');
  writeAscii(buf, EMAIL_ADDRESS_OFFSET, 32, 'gate@example.invalid');
  writeAscii(buf, EMAIL_SMTP_OFFSET, 32, 'smtp.example.invalid');
  buf[EMAIL_DNS1_OFFSET] = 192;
  buf[EMAIL_DNS1_OFFSET + 1] = 0;
  buf[EMAIL_DNS1_OFFSET + 2] = 2;
  buf[EMAIL_DNS1_OFFSET + 3] = 1;
  buf.writeUInt16LE(587, EMAIL_SMTP_PORT_OFFSET);
  buf[GMT_OFFSET_OFFSET] = -6 & 0xff;
  buf[EMAIL_AUTH_OFFSET] = 1;
  writeAscii(buf, DSL_USER_ID_OFFSET, 32, 'dsl-user');
  writeAscii(buf, DSL_PASSWORD_OFFSET, 16, CELL_PASS_BOARD);
  buf[EMAIL_DSBL_OFFSET] = 0;

  // Email Notifications
  buf[TX_NOTIFY_OFFSET] = 1;
  buf[TX_NOTIFY_OFFSET + 52] = 1;
  buf[DEV_NOTIFY_OFFSET] = 2; // access_code
  buf[DEV_NOTIFY_OFFSET + 1] = 42;
  buf[DEV_NOTIFY_OFFSET + 2] = 0;
  buf[DEV_NOTIFY_OFFSET + 3] = 0;

  // Troubleshooting tail (opcode 0x19)
  buf[TROUBLESHOOTING_OFFSET] = 198;
  buf[TROUBLESHOOTING_OFFSET + 1] = 51;
  buf[TROUBLESHOOTING_OFFSET + 2] = 100;
  buf[TROUBLESHOOTING_OFFSET + 3] = 10;
  buf[TROUBLESHOOTING_OFFSET + 4] = 198;
  buf[TROUBLESHOOTING_OFFSET + 5] = 51;
  buf[TROUBLESHOOTING_OFFSET + 6] = 100;
  buf[TROUBLESHOOTING_OFFSET + 7] = 1;
  buf[TROUBLESHOOTING_OFFSET + 8] = 255;
  buf[TROUBLESHOOTING_OFFSET + 9] = 255;
  buf[TROUBLESHOOTING_OFFSET + 10] = 255;
  buf[TROUBLESHOOTING_OFFSET + 11] = 0;
  buf.writeUInt16BE(1500, TROUBLESHOOTING_OFFSET + 12);
  buf[TROUBLESHOOTING_OFFSET + 14] = 0; // inverted -> Yes
  buf[TROUBLESHOOTING_OFFSET + 15] = 0x66;
  buf[TROUBLESHOOTING_OFFSET + 16] = 0x55;
  buf[TROUBLESHOOTING_OFFSET + 17] = 0x44;
  buf[TROUBLESHOOTING_OFFSET + 18] = 0x33;
  buf[TROUBLESHOOTING_OFFSET + 19] = 0x22;
  buf[TROUBLESHOOTING_OFFSET + 20] = 0x11;

  return buf;
}

const byKey = (rows: GateSetting[]) => new Map(rows.map((row) => [row.key, row]));

test('settingFields1812 covers all 12 groups and locked relay name metadata', () => {
  const fields = settingFields1812();
  const groups = new Set(fields.map((field) => field.group));
  for (const group of SETTING_GROUPS_1812) {
    assert.equal(groups.has(group), true, `missing group ${group}`);
  }
  assert.equal(groups.size, 12);

  for (const key of RELAY_NAME_KEYS_1812) {
    const row = fields.find((field) => field.key === key);
    assert.ok(row, `missing ${key}`);
    assert.equal(row.maxLength, 15);
    assert.equal(row.editable, true);
    assert.equal(row.kind, 'text');
  }

  const tcp = fields.find((field) => field.key === 'tcpSupport');
  assert.ok(tcp);
  assert.equal(tcp.editable, false);

  const master = fields.find((field) => field.key === 'masterCode');
  assert.ok(master);
  assert.equal(master.editable, false);
  assert.equal(master.secret, true);

  assert.deepEqual(settingMetadataByKey1812('relay0Name'), { grp: 'Relays', name: 'Relay 0 name' });
  assert.equal(settingMetadataByKey1812('doesNotExist'), undefined);
});

test('decodeSettings1812 decodes all 12 groups with raw secrets and excludes secrets from working map', () => {
  const buf = makeFixture();
  const rows = decodeSettings1812({ [DATA1812_FILE]: buf });
  const map = byKey(rows);

  // Raw secrets (HTTP callers mask them before returning to clients)
  assert.equal(map.get('masterCode')?.value, '0007');
  assert.equal(map.get('password')?.value, 'Ab12Cd');
  assert.equal(map.get('dslPassword')?.value, 'CellPass');

  // Absent from working-copy map
  const working = decodeWorkingSettings1812({ [DATA1812_FILE]: buf });
  for (const key of SECRET_SETTING_KEYS_1812) {
    assert.equal(key in working, false, `secret ${key} must not appear in working map`);
  }

  // Spot-check locked Section 3.2 encodings
  assert.equal(map.get('intercomMode')?.value, 'Yes');
  assert.equal(map.get('slaveMode')?.value, 'No');
  assert.equal(map.get('tcpSupport')?.value, '1');
  assert.equal(map.get('talkTime')?.value, '1:00');
  assert.equal(map.get('relay0Name')?.value, 'Gate Relay 0');
  assert.equal(map.get('relay7Name')?.value, 'Gate Relay 7');
  assert.equal(map.get('expansionRelayCount')?.value, '2');
  assert.equal(map.get('timeZone1Time')?.value, '06:00-18:30');
  assert.equal(map.get('timeZone1Days')?.value, '-MTWTF-');
  assert.equal(map.get('timeZone1Holiday')?.value, 'Yes');
  assert.equal(map.get('timeZone1Relays')?.value, '0,2');
  assert.equal(map.get('holdOpen1Time')?.value, '08:00-17:00');
  assert.equal(map.get('holdOpen1Days')?.value, 'SM-----');
  assert.equal(map.get('holdOpen1Relays')?.value, '1');
  assert.equal(map.get('callForwardMode')?.value, '2');
  assert.deepEqual(map.get('callForwardMode')?.options, [
    { value: '0', label: 'Off' },
    { value: '1', label: 'Always' },
    { value: '2', label: 'Scheduled' },
  ]);
  assert.equal(map.get('emailDisabled')?.value, '0');
  assert.deepEqual(map.get('emailDisabled')?.options, [
    { value: '0', label: 'Email enabled' },
    { value: '1', label: 'Email disabled' },
  ]);
  assert.equal(map.get('dndEnabled')?.value, 'Yes');
  assert.equal(map.get('holiday1Date')?.value, '12-25');
  assert.equal(map.get('holiday1Year')?.value, '26');
  assert.equal(map.get('facilityCode1')?.value, '1234');
  assert.equal(map.get('flashCode1Device')?.value, 'card:12345');
  assert.equal(map.get('flashCode1RelayMode')?.value, 'hold');
  assert.equal(map.get('flashCode1TimeZones')?.value, '1,2');
  assert.equal(map.get('emailDns1')?.value, '192.0.2.1');
  assert.equal(map.get('emailSmtpPort')?.value, '587');
  assert.equal(map.get('emailGmtOffset')?.value, '-6');
  assert.equal(map.get('notifyTx00')?.value, 'Yes');
  assert.equal(map.get('notifyTx00')?.name, 'Network — Unsuccessful');
  assert.equal(map.get('notifyTx19')?.name, 'Free Exit');
  assert.equal(map.get('notifyTx34')?.value, 'Yes');
  assert.equal(map.get('notifyTx34')?.name, 'RS485 — Additional Relay — Off Line');
  assert.equal(map.get('devNotify1')?.name, 'Device filter 1');
  assert.equal(map.get('devNotify1')?.value, 'access_code:00042');
  assert.equal(map.get('tsIpAddress')?.value, '198.51.100.10');
  assert.equal(map.get('tsPortNumber')?.value, '1500');
  assert.equal(map.get('tsMultipleSystem')?.value, 'Yes');
  assert.equal(map.get('tsMacAddress')?.value, '11:22:33:44:55:66');
});

test('applySettings1812 round-trips edits across groups while preserving unmapped gaps', () => {
  const base = makeFixture();
  const res = applySettings1812(
    { [DATA1812_FILE]: base },
    {
      accountName: 'Updated Site',
      intercomMode: 'No',
      slaveMode: 'Yes',
      relay0Name: 'North Entry',
      relay1StrikeTime: '12',
      timeZone1Time: '07:15-19:45',
      timeZone1Days: '-M-W-F-',
      timeZone1Holiday: 'No',
      timeZone1Relays: '0,3',
      holdOpen1Relays: '1,2',
      callForwardMode: '1',
      dndEnabled: 'No',
      holiday1Date: '07-04',
      holiday1Year: '27',
      facilityCode1: '4321',
      flashCode1Device: 'access_code:77',
      emailDns1: '192.0.2.53',
      emailGmtOffset: '5',
      notifyTx01: 'Yes',
      devNotify2: 'card:987',
      // Echoed bullet masks must be ignored
      masterCode: '••••',
      password: '••••••',
      dslPassword: '••••••••',
    },
  );

  const out = must(res.files[DATA1812_FILE]);
  const map = byKey(decodeSettings1812(res.files));
  assert.equal(map.get('accountName')?.value, 'Updated Site');
  assert.equal(map.get('intercomMode')?.value, 'No');
  assert.equal(out[INTERCOM_MODE_OFFSET], 1);
  assert.equal(map.get('slaveMode')?.value, 'Yes');
  assert.equal(out[SLAVE_MODE_OFFSET], 0);
  assert.equal(map.get('relay0Name')?.value, 'North Entry');
  assert.equal(map.get('relay1StrikeTime')?.value, '12');
  assert.equal(map.get('timeZone1Time')?.value, '07:15-19:45');
  assert.equal(map.get('timeZone1Days')?.value, '-M-W-F-');
  assert.equal(map.get('timeZone1Holiday')?.value, 'No');
  assert.equal(map.get('timeZone1Relays')?.value, '0,3');
  assert.equal(map.get('holdOpen1Relays')?.value, '1,2');
  assert.equal(map.get('callForwardMode')?.value, '1');
  assert.equal(map.get('dndEnabled')?.value, 'No');
  assert.equal(map.get('holiday1Date')?.value, '07-04');
  assert.equal(map.get('holiday1Year')?.value, '27');
  assert.equal(map.get('facilityCode1')?.value, '4321');
  assert.equal(map.get('flashCode1Device')?.value, 'access_code:00077');
  assert.equal(map.get('emailDns1')?.value, '192.0.2.53');
  assert.equal(map.get('emailGmtOffset')?.value, '5');
  assert.equal(map.get('notifyTx01')?.value, 'Yes');
  assert.equal(map.get('devNotify2')?.value, 'card:987');

  // Secrets untouched when bullets echoed
  assert.equal(
    out
      .subarray(MASTER_CODE_OFFSET, MASTER_CODE_OFFSET + 2)
      .equals(base.subarray(MASTER_CODE_OFFSET, MASTER_CODE_OFFSET + 2)),
    true,
  );
  assert.equal(
    out
      .subarray(PASSWORD_OFFSET, PASSWORD_OFFSET + 6)
      .equals(base.subarray(PASSWORD_OFFSET, PASSWORD_OFFSET + 6)),
    true,
  );
  assert.equal(
    out
      .subarray(DSL_PASSWORD_OFFSET, DSL_PASSWORD_OFFSET + 16)
      .equals(base.subarray(DSL_PASSWORD_OFFSET, DSL_PASSWORD_OFFSET + 16)),
    true,
  );

  // Gap preservation
  for (const offset of [
    0x0002, 0x0004, 0x0049, 0x010f, 0x0239, 0x023a, 0x0270, 0x02d0, 0x17d2, 0x17ff,
  ]) {
    assert.equal(out[offset], base[offset], `gap byte 0x${offset.toString(16)} changed`);
  }
  assert.ok(res.bytes.length > 0);
  assert.equal(res.map.length, 96);
  assert.ok(res.map.some((byte) => byte === 1));
});

test('decode preserves out-of-range SystemAttNum, StrikeTimeTries/Min, NumberRings, and HangUp as raw tokens and TalkTime edges', () => {
  const buf = makeFixture();
  buf[SYSTEM_ATT_NUM_OFFSET] = 12;
  buf[STRIKE_TIME_TRIES_OFFSET] = 15;
  buf[STRIKE_TIME_MIN_OFFSET] = 20;
  buf[NUMBER_RINGS_OFFSET] = 100;
  buf[HANG_UP_OFFSET] = 10;
  buf[TALK_TIME_OFFSET] = 10; // 0:10

  let map = byKey(decodeSettings1812({ [DATA1812_FILE]: buf }));
  assert.equal(map.get('systemAttNum')?.value, '? (0xc)');
  assert.equal(map.get('strikeTimeTries')?.value, '? (0xf)');
  assert.equal(map.get('strikeTimeMin')?.value, '? (0x14)');
  assert.equal(map.get('numberRings')?.value, '? (0x64)');
  assert.equal(map.get('hangUp')?.value, '? (0xa)');
  assert.equal(map.get('talkTime')?.value, '0:10');

  buf[SYSTEM_ATT_NUM_OFFSET] = 0;
  map = byKey(decodeSettings1812({ [DATA1812_FILE]: buf }));
  assert.equal(map.get('systemAttNum')?.value, '');

  // TalkTime round-trip edges (true wire seconds 10..255 = 0:10..4:15)
  for (const [text, expectedByte, decoded] of [
    ['0:10', 10, '0:10'],
    ['0:49', 49, '0:49'],
    ['0:50', 50, '0:50'],
    ['0:59', 59, '0:59'],
    ['1:00', 60, '1:00'],
    ['4:15', 255, '4:15'],
  ] as const) {
    const res = applySettings1812({ [DATA1812_FILE]: buf }, { talkTime: text });
    assert.equal(must(res.files[DATA1812_FILE])[TALK_TIME_OFFSET], expectedByte);
    assert.equal(byKey(decodeSettings1812(res.files)).get('talkTime')?.value, decoded);
  }
  for (const invalid of ['0:09', '0:00', '4:16']) {
    assert.throws(
      () => applySettings1812({ [DATA1812_FILE]: buf }, { talkTime: invalid }),
      (err: { status?: number }) => err.status === 400,
    );
  }
});

test('emailGmtOffset -1 (0xFF) round-trips, prototype keys and non-scalars rejected, and no-op canonicalization leaves bytes untouched', () => {
  const buf = makeFixture();
  // G-5: GMT -1 is raw byte 0xFF
  buf[GMT_OFFSET_OFFSET] = 0xff;
  assert.equal(
    byKey(decodeSettings1812({ [DATA1812_FILE]: buf })).get('emailGmtOffset')?.value,
    '-1',
  );
  const gmtRes = applySettings1812({ [DATA1812_FILE]: buf }, { emailGmtOffset: '-1' });
  assert.equal(must(gmtRes.files[DATA1812_FILE])[GMT_OFFSET_OFFSET], 0xff);
  assert.equal(gmtRes.changed.length, 0);

  // G-13: prototype-property keys refused
  for (const badDevice of ['constructor:123', 'toString:123']) {
    assert.throws(
      () => applySettings1812({ [DATA1812_FILE]: buf }, { devNotify1: badDevice }),
      (err: { status?: number }) => err.status === 400,
    );
  }

  // G-14: non-nullish non-scalars refused
  for (const badVal of [{ bad: 1 }, ['a'], true]) {
    assert.throws(
      () => applySettings1812({ [DATA1812_FILE]: buf }, { accountName: badVal }),
      (err: { status?: number }) => err.status === 400,
    );
  }

  // G-15: echoing decoded values leaves original bytes untouched; explicit '25' over 0xFFFF is a real edit.
  const raw = makeFixture();
  raw[EMAIL_SMTP_PORT_OFFSET] = 0xff;
  raw[EMAIL_SMTP_PORT_OFFSET + 1] = 0xff;
  const rawMap = byKey(decodeSettings1812({ [DATA1812_FILE]: raw }));
  const smtpDecoded = rawMap.get('emailSmtpPort')?.value;
  const phoneDarhDecoded = rawMap.get('phoneDarh')?.value;
  assert.equal(smtpDecoded, '65535');
  const noopRes = applySettings1812(
    { [DATA1812_FILE]: raw },
    { accountName: 'New', emailSmtpPort: smtpDecoded, phoneDarh: phoneDarhDecoded },
  );
  const noopData = must(noopRes.files[DATA1812_FILE]);
  assert.equal(noopData[EMAIL_SMTP_PORT_OFFSET], 0xff);
  assert.equal(noopData[EMAIL_SMTP_PORT_OFFSET + 1], 0xff);
  assert.equal(noopData[0x000f], 0xff);
  assert.deepEqual(
    noopRes.changed.map((c) => c.key),
    ['accountName'],
  );
  const editRes = applySettings1812({ [DATA1812_FILE]: raw }, { emailSmtpPort: '25' });
  assert.deepEqual(
    editRes.changed.map((c) => c.key),
    ['emailSmtpPort'],
  );
  assert.equal(must(editRes.files[DATA1812_FILE]).readUInt16LE(EMAIL_SMTP_PORT_OFFSET), 25);

  // G-4 seam: skipValidation bypasses firmware gates and tone uniqueness
  const fw5: BoardInfo = { boardId: 1971, fwRev: 5, compatSuffix: 'AA' };
  assert.doesNotThrow(() =>
    applySettings1812(
      { [DATA1812_FILE]: buf },
      { emailSmtpPort: '587', relay1ToneMomentary: '1' },
      fw5,
      { skipValidation: true },
    ),
  );
});

test('applySettings1812 enforces relay tone uniqueness with HTTP 409', () => {
  const buf = makeFixture();
  assert.throws(
    () => applySettings1812({ [DATA1812_FILE]: buf }, { relay1ToneMomentary: '1' }),
    (err: { status?: number }) => err.status === 409,
  );
  // Setting a distinct tone succeeds
  const ok = applySettings1812({ [DATA1812_FILE]: buf }, { relay1ToneMomentary: '9' });
  assert.equal(byKey(decodeSettings1812(ok.files)).get('relay1ToneMomentary')?.value, '9');
  // Clearing tone to blank writes 0x0C
  const cleared = applySettings1812(ok.files, { relay1ToneMomentary: '' });
  assert.equal(
    must(cleared.files[DATA1812_FILE])[RELAYS_OFFSET + RELAY_STRIDE + 0x10],
    RELAY_TONE_NONE,
  );
});

test('applySettings1812 enforces firmware gates (fwRev 5, 11, 12, 21)', () => {
  const buf = makeFixture();
  const fw5: BoardInfo = { boardId: 1971, fwRev: 5, compatSuffix: 'AA' };
  const fw11: BoardInfo = { boardId: 1971, fwRev: 11, compatSuffix: 'AA' };
  const fw12: BoardInfo = { boardId: 1971, fwRev: 12, compatSuffix: 'AA' };
  const fw21: BoardInfo = { boardId: 1971, fwRev: 21, compatSuffix: 'AB' };

  assert.throws(
    () => applySettings1812({ [DATA1812_FILE]: buf }, { emailSmtpPort: '2525' }, fw5),
    (err: { status?: number }) => err.status === 400,
  );
  assert.doesNotThrow(() =>
    applySettings1812({ [DATA1812_FILE]: buf }, { emailSmtpPort: '587' }, fw5),
  );
  assert.doesNotThrow(() =>
    applySettings1812({ [DATA1812_FILE]: buf }, { emailSmtpPort: '25' }, fw5),
  );

  assert.throws(
    () => applySettings1812({ [DATA1812_FILE]: buf }, { speakerDuringDialing: 'No' }, fw11),
    (err: { status?: number }) => err.status === 400,
  );
  assert.throws(
    () => applySettings1812({ [DATA1812_FILE]: buf }, { emailSmtp: '192.168.1.10' }, fw11),
    (err: { status?: number }) => err.status === 400,
  );

  assert.doesNotThrow(() =>
    applySettings1812({ [DATA1812_FILE]: buf }, { speakerDuringDialing: 'No' }, fw12),
  );
  assert.doesNotThrow(() =>
    applySettings1812({ [DATA1812_FILE]: buf }, { emailSmtp: '192.168.1.10' }, fw12),
  );

  const fields21 = settingFields1812(fw21);
  const account = fields21.find((field) => field.key === 'accountName');
  assert.ok(account?.help?.includes('above 20'));
});

test('applySettings1812 rejects unknown keys, read-only fields, and out-of-range values', () => {
  const buf = makeFixture();
  assert.throws(
    () => applySettings1812({ [DATA1812_FILE]: buf }, { noSuchKey: '1' }),
    (err: { status?: number }) => err.status === 400,
  );
  assert.throws(
    () => applySettings1812({ [DATA1812_FILE]: buf }, { tcpSupport: '0' }),
    (err: { status?: number }) => err.status === 400,
  );
  assert.throws(
    () => applySettings1812({ [DATA1812_FILE]: buf }, { masterCode: '1234' }),
    (err: { status?: number }) => err.status === 400,
  );
  assert.throws(
    () => applySettings1812({ [DATA1812_FILE]: buf }, { tsIpAddress: '192.0.2.99' }),
    (err: { status?: number }) => err.status === 400,
  );
  assert.throws(
    () => applySettings1812({ [DATA1812_FILE]: buf }, { relay0StrikeTime: '100' }),
    (err: { status?: number }) => err.status === 400,
  );
  assert.throws(
    () => applySettings1812({ [DATA1812_FILE]: buf }, { relay0Name: '1234567890123456' }),
    (err: { status?: number }) => err.status === 400,
  );
  assert.throws(
    () => applySettings1812({ [DATA1812_FILE]: buf }, { systemAttNum: '10' }),
    (err: { status?: number }) => err.status === 400,
  );
});

test('flashCode RelayMode and TimeZones own disjoint bits regardless of key order (N3-1)', () => {
  const offset = FLASH_CODES_OFFSET + 0x17;
  const legacy = makeFixture();
  legacy[offset] = 0x0a; // momentary + legacy mixed T1 (0x02) + T3 (0x08)

  // Both key orders succeed and yield hold + T1 (0x82)
  const orderA = applySettings1812(
    { [DATA1812_FILE]: legacy },
    { flashCode1RelayMode: 'hold', flashCode1TimeZones: '1' },
  );
  const orderB = applySettings1812(
    { [DATA1812_FILE]: legacy },
    { flashCode1TimeZones: '1', flashCode1RelayMode: 'hold' },
  );
  assert.equal(must(orderA.files[DATA1812_FILE])[offset], 0x82);
  assert.equal(must(orderB.files[DATA1812_FILE])[offset], 0x82);

  // Editing RelayMode alone preserves bits 0..6 (0x0A -> 0x8A)
  const modeOnly = applySettings1812({ [DATA1812_FILE]: legacy }, { flashCode1RelayMode: 'hold' });
  assert.equal(must(modeOnly.files[DATA1812_FILE])[offset], 0x8a);

  // Editing TimeZones alone preserves bit 7 (0x8A -> 0x84 for T2)
  const tzOnly = applySettings1812(modeOnly.files, { flashCode1TimeZones: '2' });
  assert.equal(must(tzOnly.files[DATA1812_FILE])[offset], 0x84);
});

test('flashCode echo comparison uses original base for both key orders and modes on 0xFF and 0x03 (A-3)', () => {
  const offset = FLASH_CODES_OFFSET + 0x17;
  for (const byte of [0xff, 0x03]) {
    const img = makeFixture();
    img[offset] = byte;
    const decoded = decodeSettings1812({ [DATA1812_FILE]: img });
    const modeVal = must(decoded.find((s) => s.key === 'flashCode1RelayMode')).value;
    const tzVal = must(decoded.find((s) => s.key === 'flashCode1TimeZones')).value;
    const nextMode = modeVal === 'hold' ? 'momentary' : 'hold';
    const expectedByte = byte === 0xff ? 0x80 : 0x83;

    for (const skipValidation of [false, true]) {
      const orderA = applySettings1812(
        { [DATA1812_FILE]: img },
        { flashCode1RelayMode: nextMode, flashCode1TimeZones: tzVal },
        undefined,
        { skipValidation },
      );
      const orderB = applySettings1812(
        { [DATA1812_FILE]: img },
        { flashCode1TimeZones: tzVal, flashCode1RelayMode: nextMode },
        undefined,
        { skipValidation },
      );
      assert.equal(must(orderA.files[DATA1812_FILE])[offset], expectedByte);
      assert.equal(must(orderB.files[DATA1812_FILE])[offset], expectedByte);
    }
  }
});

test('unset 0xFF password and dslPassword decode as empty string (A-8)', () => {
  const img = blankData1812();
  const decoded = decodeSettings1812({ [DATA1812_FILE]: img });
  assert.equal(must(decoded.find((s) => s.key === 'password')).value, '');
  assert.equal(must(decoded.find((s) => s.key === 'dslPassword')).value, '');
  assert.equal(must(decoded.find((s) => s.key === 'masterCode')).value, '65535');
});
