import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { must } from './helpers/assert.ts';
import * as dk from '../index.ts';
import {
  ACTIVE_FC_OFFSET,
  ALLOW_TT_OFFSET,
  ANSWER_IN_OFFSET,
  ANSWER_ON_RINGS_OFFSET,
  blankData1812,
  decodeMasterCode1812,
  CALL_WAITING_OFFSET,
  CALLER_ID_ENABLED_OFFSET,
  DATA1812_FILE,
  DATA1812_SIZE,
  DIAL_AFTER_OFFSET,
  DOUBLE_RING_OFFSET,
  DSL_PASSWORD_OFFSET,
  DSL_PASSWORD_SIZE,
  EMAIL_AUTH_OFFSET,
  EMAIL_DSBL_OFFSET,
  EMAIL_SMTP_PORT_OFFSET,
  encodeCellPass1812,
  encodeMasterCode1812,
  EXPANSION_RELAY_COUNT_OFFSET,
  FLASH_CODE_COUNT,
  FLASH_CODE_STRIDE,
  FLASH_CODE_TZ_MORH_OFF,
  FLASH_CODES_OFFSET,
  GMT_OFFSET_OFFSET,
  HANG_UP_OFFSET,
  INTERCOM_MODE_OFFSET,
  MASTER_CODE_NEEDED_OFFSET,
  NUMBER_RINGS_OFFSET,
  OVERRIDE_SEC_OFFSET,
  PASSWORD_OFFSET,
  PASSWORD_SIZE,
  REBOOT_REQUIRED_OFFSET,
  RELAY_COUNT,
  RELAY_NAME_SIZE,
  RELAY_STRIDE,
  RELAY_TONE_NONE,
  RELAYS_OFFSET,
  RESIDENT_DEVICE_OFF,
  RESIDENT_DIR_CODE_OFF,
  SHARED_OFFSET,
  SLAVE_MODE_OFFSET,
  slotOffset1812,
  STRIKE_TIME_MIN_OFFSET,
  STRIKE_TIME_TRIES_OFFSET,
  SYSTEM_ATT_NUM_OFFSET,
  TALK_TIME_OFFSET,
  TCP_SUPPORT_OFFSET,
  TX_NOTIFY_COUNT,
  TX_NOTIFY_OFFSET,
  VERIFY_IGNORE_1812,
  writeAscii1812,
} from '../src/board-1812.ts';
import {
  RCV_1812_FILE_SIZE,
  RCV_1812_HEADER_SIZE,
  RCV_1812_RECORD_SIZE,
} from '../src/board-1812-events.ts';
import { addEntry1812 } from '../src/residents-1812.ts';
import { buildAccessAudit, detectRepeatedDeniedCodes } from '../src/tx-audit.ts';
import { applySettings1812 } from '../src/settings-1812.ts';
import { footageApplies } from '../src/snapshot-files.ts';
import { residentsRoutes } from '../web/routes/residents.ts';
import { createEditing } from '../web/editing.ts';
import type { ContextModule, Gate, Session } from '../web/context.ts';
import type { Modules } from '../web/modules.ts';

function testConnection() {
  if (process.env.TEST_DATABASE_URL) return { connectionString: process.env.TEST_DATABASE_URL };
  try {
    const { database } = dk.loadConfig({ args: [] });
    return dk.connectionSettings(database, database.testName);
  } catch {
    const raw = JSON.parse(
      fs.readFileSync(path.join(import.meta.dirname, '..', 'config.json'), 'utf8'),
    ) as { database?: Record<string, unknown> };
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dk-1812-db-'));
    try {
      const f = path.join(tmp, 'config.json');
      fs.writeFileSync(f, JSON.stringify({ database: raw.database || {} }), { mode: 0o600 });
      const { database } = dk.loadConfig({ file: f, env: {}, args: [] });
      return dk.connectionSettings(database, database.testName);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }
}

const TEST_DB = testConnection();

function withStore(fn: (store: dk.Store) => Promise<void>) {
  return async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dk-1812-adapter-'));
    const schema = `t_${crypto.randomBytes(6).toString('hex')}`;
    const store = await dk.openStore({
      connection: TEST_DB,
      keyFile: path.join(dir, 'key'),
      schema,
    });
    try {
      await fn(store);
    } finally {
      await store.pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await dk.closeStore(store);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };
}

function makeValid1812Image(): Buffer {
  let buf = blankData1812();
  // Zero-fill decoded ranges (like a real NUL-padded board image), leaving unmapped gaps at 0xFF.
  buf.fill(0, 0x000b, 0x0049);
  buf.fill(0, 0x0110, 0x0239);
  buf.fill(0, 0x023b, 0x0270);
  buf.fill(0, 0x02d1, 0x0321);
  buf.fill(0, 0x0321, 0x053d);
  buf.fill(0, 0x053d, 0x06c1);
  buf.fill(0, 0x178d, 0x17d2);
  // Leave Time Zones, Holidays, Hold Open, Call Forward, DND, Flash Codes dates/times/devices as 0xFF (unset).
  for (let i = 0; i < 4; i++) {
    buf.fill(0xff, 0x053d + i * 7 + 1, 0x053d + i * 7 + 5);
    buf.fill(0xff, 0x0588 + i * 7 + 1, 0x0588 + i * 7 + 5);
  }
  buf.fill(0xff, 0x057d, 0x0581); // call forward begin/end
  buf.fill(0xff, 0x0583, 0x0587); // DND begin/end
  for (let i = 0; i < 30; i++) buf.fill(0xff, 0x0321 + i * 18 + 0x0f, 0x0321 + i * 18 + 0x12);
  for (let i = 0; i < 10; i++) buf.fill(0xff, 0x05b8 + i * 24 + 0x0f, 0x05b8 + i * 24 + 0x17);
  for (let i = 0; i < 20; i++) buf.fill(0xff, 0x02d1 + i * 4, 0x02d1 + i * 4 + 4);
  encodeMasterCode1812(buf, '1234');
  buf[DOUBLE_RING_OFFSET] = 0;
  buf[CALL_WAITING_OFFSET] = 0;
  buf[ALLOW_TT_OFFSET] = 1;
  buf[DIAL_AFTER_OFFSET] = 0;
  buf[TALK_TIME_OFFSET] = 60; // 1:00
  buf[NUMBER_RINGS_OFFSET] = 4;
  buf[HANG_UP_OFFSET] = 3;
  buf[OVERRIDE_SEC_OFFSET] = 0;
  buf[ANSWER_IN_OFFSET] = 0;
  buf[ANSWER_ON_RINGS_OFFSET] = 2;
  buf[MASTER_CODE_NEEDED_OFFSET] = 1;
  buf[SHARED_OFFSET] = 0;
  buf[SYSTEM_ATT_NUM_OFFSET] = 5;
  buf[INTERCOM_MODE_OFFSET] = 0;
  buf[TCP_SUPPORT_OFFSET] = 1;
  writeAscii1812(buf, PASSWORD_OFFSET, PASSWORD_SIZE, 'secret');
  buf[ACTIVE_FC_OFFSET] = 0;
  buf[STRIKE_TIME_TRIES_OFFSET] = 3;
  buf[SLAVE_MODE_OFFSET] = 1;
  buf[STRIKE_TIME_MIN_OFFSET] = 2;
  buf.writeUInt16LE(587, EMAIL_SMTP_PORT_OFFSET);
  buf.fill(0, TX_NOTIFY_OFFSET, TX_NOTIFY_OFFSET + TX_NOTIFY_COUNT);
  buf[GMT_OFFSET_OFFSET] = 0;
  buf[EMAIL_AUTH_OFFSET] = 1;
  writeAscii1812(buf, DSL_PASSWORD_OFFSET, DSL_PASSWORD_SIZE, encodeCellPass1812('CellPass'));
  buf[EMAIL_DSBL_OFFSET] = 0;
  buf[REBOOT_REQUIRED_OFFSET] = 0;
  buf[CALLER_ID_ENABLED_OFFSET] = 1;
  buf[EXPANSION_RELAY_COUNT_OFFSET] = 2;
  for (let i = 0; i < RELAY_COUNT; i++) {
    const off = RELAYS_OFFSET + i * RELAY_STRIDE;
    buf[off + 0x0f] = 5;
    buf[off + 0x10] = RELAY_TONE_NONE;
    buf[off + 0x11] = RELAY_TONE_NONE;
    buf[off + 0x12] = RELAY_TONE_NONE;
    buf[off + 0x13] = RELAY_TONE_NONE;
  }
  for (let i = 0; i < FLASH_CODE_COUNT; i++) {
    buf[FLASH_CODES_OFFSET + i * FLASH_CODE_STRIDE + FLASH_CODE_TZ_MORH_OFF] = 0;
  }
  // Arbitrary non-0xFF bytes in an unmapped gap (`0x0049..0x004C`).
  buf[0x0049] = 0x12;
  buf[0x004a] = 0x34;
  writeAscii1812(buf, RELAYS_OFFSET + 0 * RELAY_STRIDE, RELAY_NAME_SIZE, 'Main Gate');
  writeAscii1812(buf, RELAYS_OFFSET + 1 * RELAY_STRIDE, RELAY_NAME_SIZE, 'Side Gate');
  buf[RELAYS_OFFSET + 0 * RELAY_STRIDE + 0x10] = 7; // Relay 0 momentary tone
  buf = addEntry1812(buf, {
    slotIndex: 0,
    name: 'Resident One',
    devType: 'access_code',
    deviceNumber: '12345',
    relayMode: 'momentary',
  });
  buf = addEntry1812(buf, {
    slotIndex: 23, // DirCode 24 (phone allowed)
    name: 'Resident Two',
    phone: '555-0199',
    devType: 'card',
    deviceNumber: '42001',
    relayMode: 'hold',
  });
  buf = addEntry1812(buf, {
    slotIndex: 50, // dev-51
    name: 'Fob Only',
    devType: 'transmitter',
    deviceNumber: '9001',
    relayMode: 'momentary',
  });
  return buf;
}

function makeRcv1812Record(opts: {
  month: number;
  day: number;
  minute: number;
  hour24: number;
  dirCode?: number;
  device?: number;
  eventCode: number;
  relayMask?: number;
}): Buffer {
  const rec = Buffer.alloc(RCV_1812_RECORD_SIZE, 0);
  rec[0] = opts.month;
  rec[1] = opts.day;
  rec[2] = opts.minute;
  rec[3] = opts.hour24 & 0x1f;
  rec[4] = opts.dirCode ?? 0;
  const device = opts.device ?? 0;
  rec[6] = device & 0xff;
  rec[7] = (device >> 8) & 0xff;
  rec[8] = (device >> 16) & 0xff;
  rec[9] = opts.eventCode;
  rec[10] = opts.relayMask ?? 0;
  return rec;
}

test('series1812Adapter: round-trip, rebuild, gap preservation, and DirCode anomaly failure', () => {
  const adapter = dk.getFamilyAdapter('series1812');
  const data = makeValid1812Image();
  const files = { [DATA1812_FILE]: data };

  assert.deepEqual(VERIFY_IGNORE_1812, [[0x17d4, 0x17e9]]);
  const roundTrip = adapter.directory.checkRoundTrip(files, null);
  assert.equal(roundTrip.ok, true, JSON.stringify(roundTrip.problems));

  const working = adapter.directory.decodeWorking(files, null);
  assert.equal(working.systemFamily, 'series1812');
  assert.equal('masterCode' in working.settings, false);
  assert.equal('password' in working.settings, false);
  assert.equal('dslPassword' in working.settings, false);
  assert.equal(working.extra?.['0049'], '1234');

  const rebuild = adapter.directory.checkRebuild(files, null);
  assert.equal(rebuild.ok, true, JSON.stringify(rebuild.problems));

  // G-2: RebootRequired = 0x07 must pass round-trip and rebuild verbatim.
  const rebootImg = Buffer.from(data);
  rebootImg[REBOOT_REQUIRED_OFFSET] = 0x07;
  assert.equal(adapter.directory.checkRoundTrip({ [DATA1812_FILE]: rebootImg }, null).ok, true);
  assert.equal(adapter.directory.checkRebuild({ [DATA1812_FILE]: rebootImg }, null).ok, true);

  // G-3: Empty slot with DirCode === 0x00 and stale non-0xFF name bytes passes round-trip and rebuild.
  const staleSlotImg = Buffer.from(data);
  const emptyOff = slotOffset1812(5);
  staleSlotImg[emptyOff + 0] = 0x41; // stale 'A'
  staleSlotImg[emptyOff + RESIDENT_DIR_CODE_OFF] = 0x00;
  staleSlotImg[emptyOff + 0x24] = 0xff; // empty DevType
  assert.equal(adapter.directory.checkRoundTrip({ [DATA1812_FILE]: staleSlotImg }, null).ok, true);
  assert.equal(adapter.directory.checkRebuild({ [DATA1812_FILE]: staleSlotImg }, null).ok, true);

  // G-4: Blank 0xFF image now round-trips ok:true without throwing.
  const blankRt = adapter.directory.checkRoundTrip({ [DATA1812_FILE]: blankData1812() }, null);
  assert.equal(blankRt.ok, true, JSON.stringify(blankRt.problems));

  // G-4: Pre-existing duplicate relay tones on a pulled image must round-trip without throwing HTTP 409.
  const dupToneImg = Buffer.from(data);
  dupToneImg[RELAYS_OFFSET + 0 * RELAY_STRIDE + 0x10] = 5;
  dupToneImg[RELAYS_OFFSET + 1 * RELAY_STRIDE + 0x10] = 5;
  const dupToneRt = adapter.directory.checkRoundTrip({ [DATA1812_FILE]: dupToneImg }, null);
  assert.equal(dupToneRt.ok, true, JSON.stringify(dupToneRt.problems));

  // Corrupt DirCode on slot 0 -> checkRoundTrip must fail baseOk.
  const bad = Buffer.from(data);
  bad[slotOffset1812(0) + RESIDENT_DIR_CODE_OFF] = 9;
  const badRt = adapter.directory.checkRoundTrip({ [DATA1812_FILE]: bad }, null);
  assert.equal(badRt.ok, false);
  assert.match(badRt.problems[0]?.error ?? '', /instead of 1/);
});

test('series1812Adapter: secrets extraction, summaryCounts, relayLabels, local-sync, changeDetails, entry codes', () => {
  const adapter = dk.getFamilyAdapter('series1812');
  const base = makeValid1812Image();
  const modified = must(
    applySettings1812(
      { [DATA1812_FILE]: base },
      {
        password: 'newpw',
        dslPassword: 'other',
        relay0Name: 'Front Gate',
      },
    ).files[DATA1812_FILE],
  );

  const secrets = adapter.directory.extractWorkingSecrets?.(
    { [DATA1812_FILE]: base },
    { [DATA1812_FILE]: modified },
  );
  assert.deepEqual(secrets, { password: 'newpw', dslPassword: 'other' });
  assert.equal(
    adapter.directory.extractWorkingSecrets?.({ [DATA1812_FILE]: base }, { [DATA1812_FILE]: base }),
    null,
  );

  assert.deepEqual(adapter.directory.summaryCounts({ [DATA1812_FILE]: base }, null), {
    residentsCount: 2,
    cardsCount: 3,
  });

  assert.deepEqual(adapter.relays.relayLabels({ [DATA1812_FILE]: base }), {
    0: 'Main Gate',
    1: 'Side Gate',
  });
  assert.equal(adapter.directory.grantAccessDigit({ [DATA1812_FILE]: base }), '7');

  const packed = adapter.directory.packLocalSyncImage({ [DATA1812_FILE]: base });
  assert.equal(packed.length, DATA1812_SIZE);
  const unpacked = adapter.directory.unpackLocalSyncImage(packed);
  assert.equal(must(unpacked[DATA1812_FILE]).equals(base), true);

  const details = adapter.directory.changeDetails(
    { [DATA1812_FILE]: base },
    null,
    { [DATA1812_FILE]: modified },
    null,
  );
  const passwordChange = details.find((c) => c.key === 'password');
  assert.ok(passwordChange);
  assert.equal(passwordChange.fields[0]?.from, '••••');
  assert.equal(passwordChange.fields[0]?.to, '••••');
  assert.ok(details.find((c) => c.key === 'relay0Name'));

  // G-8: Same-length password and dslPassword edits must still be reported (masked).
  const sameLen = must(
    applySettings1812(
      { [DATA1812_FILE]: base },
      {
        password: 'abc123',
        dslPassword: '12345678',
      },
    ).files[DATA1812_FILE],
  );
  const sameLenDetails = adapter.directory.changeDetails(
    { [DATA1812_FILE]: base },
    null,
    { [DATA1812_FILE]: sameLen },
    null,
  );
  const pwSame = sameLenDetails.find((c) => c.key === 'password');
  const dslSame = sameLenDetails.find((c) => c.key === 'dslPassword');
  assert.ok(pwSame, 'expected same-length password change');
  assert.ok(dslSame, 'expected same-length dslPassword change');
  assert.equal(pwSame.label, 'Gate setting: General');
  assert.equal(pwSame.fields[0]?.field, 'Board password');
  assert.equal(pwSame.fields[0]?.from, '••••');
  assert.equal(pwSame.fields[0]?.to, '••••');
  assert.equal(dslSame.label, 'Gate setting: Board Email');
  assert.equal(dslSame.fields[0]?.field, 'DSL password');
  assert.equal(dslSame.fields[0]?.from, '••••');
  assert.equal(dslSame.fields[0]?.to, '••••');

  const code = adapter.directory.generateEntryCode(['12345']);
  assert.match(code, /^\d{5}$/);
  assert.notEqual(code, '12345');

  assert.equal(
    adapter.directory.portalEligibility.isRowEligible({
      type: 'Resident',
      deviceOnly: false,
      slotIndex: 0,
    }),
    true,
  );
  assert.equal(
    adapter.directory.portalEligibility.isRowEligible({
      type: 'Device',
      deviceOnly: true,
      slotIndex: 50,
    }),
    false,
  );
  assert.equal(
    adapter.directory.deviceSlotHolds({ type: 'Resident', deviceOnly: false, devType: 'card' }),
    true,
  );
  assert.equal(
    adapter.directory.deviceSlotHolds({
      type: 'Resident',
      deviceOnly: false,
      devType: 'access_code',
    }),
    false,
  );
});

test('series1812Adapter: transactions codec & detectRepeatedDeniedCodes handles Access Code (0x1E)', () => {
  const adapter = dk.getFamilyAdapter('series1812');
  const buf = Buffer.alloc(RCV_1812_FILE_SIZE, 0xff);
  buf[0] = 0x00;
  buf.writeUInt16LE(3, 1);
  buf.writeUInt16LE(0, 3);
  const r0 = makeRcv1812Record({
    month: 6,
    day: 10,
    hour24: 14,
    minute: 1,
    eventCode: 0x1e,
    device: 12345,
  });
  const r1 = makeRcv1812Record({
    month: 6,
    day: 10,
    hour24: 14,
    minute: 2,
    eventCode: 0x1e,
    device: 12345,
  });
  const r2 = makeRcv1812Record({
    month: 6,
    day: 10,
    hour24: 14,
    minute: 3,
    eventCode: 0x1f,
    device: 12345,
    relayMask: 0x80,
  });
  r0.copy(buf, RCV_1812_HEADER_SIZE + 0 * RCV_1812_RECORD_SIZE);
  r1.copy(buf, RCV_1812_HEADER_SIZE + 1 * RCV_1812_RECORD_SIZE);
  r2.copy(buf, RCV_1812_HEADER_SIZE + 2 * RCV_1812_RECORD_SIZE);

  const ordered = adapter.transactions.orderPull(buf, new Date(2026, 5, 11));
  assert.equal(ordered.length, 3);
  const ord0 = must(ordered[0]);
  assert.equal(adapter.transactions.dedupKey(ord0.raw).length, 22);
  assert.equal(
    adapter.transactions.minuteRawPrefix({ month: 6, day: 10, hour: 14, minute: 1 }),
    '060a01',
  );
  assert.deepEqual(adapter.transactions.decodeRelayNumbers(must(ordered[2])), [0]);
  assert.equal(adapter.transactions.buildTxMarker(buf), '500');

  const decoded = adapter.transactions.decodeEvent(ord0);
  assert.equal(decoded.eventType, 'Access Code');
  assert.equal(decoded.access, 'Deny');

  // G-16: 24-hour formatting & 1812 non-footage filtering.
  assert.equal(adapter.transactions.formatTime({ hour: 14, minute: 30, pm: true }), '14:30');
  assert.equal(adapter.transactions.formatTime({ hour: 0, minute: 5, pm: false }), '00:05');
  assert.equal(footageApplies({ eventType: 'Network', access: '' }), false);
  assert.equal(footageApplies({ eventType: 'LAN Down', access: '' }), false);
  assert.equal(footageApplies({ eventType: 'RS485', access: '' }), false);
  assert.equal(footageApplies({ eventType: 'Email Queue', access: '' }), false);
  assert.equal(footageApplies({ eventType: 'Access Code', access: 'Deny' }), true);

  const burst = detectRepeatedDeniedCodes(
    ordered,
    { enabled: true, threshold: 2, windowMinutes: 5 },
    0,
    'series1812',
  );
  assert.ok(burst);
  assert.equal(burst.count, 2);
});

test('series1812Adapter: a master code word above 9999 still passes the round-trip check', () => {
  const adapter = dk.getFamilyAdapter('series1812');
  const image = makeValid1812Image();
  image[0x0000] = 0xff;
  image[0x0001] = 0xff;
  assert.equal(decodeMasterCode1812(image), '65535');
  const roundTrip = adapter.directory.checkRoundTrip({ [DATA1812_FILE]: image }, null);
  assert.equal(roundTrip.ok, true, JSON.stringify(roundTrip.problems));
});

const hasHttpStatus =
  (status: number) =>
  (err: unknown): boolean =>
    Boolean(err && typeof err === 'object' && 'status' in err && err.status === status);

test('series1812Adapter: G-11 boardInfo firmware gates through FamilySettingsCodec', () => {
  const adapter = dk.getFamilyAdapter('series1812');
  const files = { [DATA1812_FILE]: makeValid1812Image() };
  assert.throws(
    () =>
      adapter.settings.applySettingEdits(
        files,
        { emailSmtpPort: '2525' },
        { boardId: 1971, fwRev: 5, compatSuffix: 'AP' },
      ),
    hasHttpStatus(400),
  );
  assert.throws(
    () =>
      adapter.settings.applySettingEdits(
        files,
        { speakerDuringDialing: 'No' },
        { boardId: 1971, fwRev: 11, compatSuffix: 'AP' },
      ),
    hasHttpStatus(400),
  );
  const fw21 = adapter.settings.decodeSettings(files, {
    boardId: 1971,
    fwRev: 21,
    compatSuffix: 'AP',
  });
  assert.ok(fw21.some((field) => /above 20/i.test(field.help ?? '')));
});

test('series1812Adapter: G-9 rebasePlan, describeConflict, and withItem for 1812 settings & resident fields', () => {
  const adapter = dk.getFamilyAdapter('series1812');
  const baseBuf = makeValid1812Image();
  const base = adapter.directory.decodeWorking({ [DATA1812_FILE]: baseBuf }, null);

  // Non-conflicting setting edit + conflicting setting edit + resident timeZones/relayMode edit.
  const mineBuf = must(
    applySettings1812(
      { [DATA1812_FILE]: baseBuf },
      {
        relay0Name: 'Mine Main',
        relay1Name: 'Mine Side',
      },
    ).files[DATA1812_FILE],
  );
  const mine = adapter.directory.decodeWorking({ [DATA1812_FILE]: mineBuf }, null);
  mine.residents = mine.residents.map((r) =>
    r.directoryCode === '01' ? { ...r, timeZones: [1], relayMode: 'hold' } : r,
  );

  const gateBuf = must(
    applySettings1812(
      { [DATA1812_FILE]: baseBuf },
      {
        relay1Name: 'Gate Side',
      },
    ).files[DATA1812_FILE],
  );
  const gate = adapter.directory.decodeWorking({ [DATA1812_FILE]: gateBuf }, null);
  gate.residents = gate.residents.map((r) =>
    r.directoryCode === '01' ? { ...r, timeZones: [2], relayMode: 'momentary' } : r,
  );

  const plan = dk.rebasePlan(base, mine, gate, 'series1812');
  assert.ok(plan.changes.some((c) => c.kind === 'setting' && c.key === 'relay0Name'));
  assert.ok(plan.conflicts.some((c) => c.kind === 'setting' && c.key === 'relay1Name'));
  assert.ok(plan.conflicts.some((c) => c.kind === 'resident' && c.key === '01'));

  const resConflict = dk.describeConflict(
    'resident',
    gate.residents.find((r) => r.directoryCode === '01'),
    mine.residents.find((r) => r.directoryCode === '01'),
  );
  assert.match(resConflict.gate, /Time zones/);
  assert.match(resConflict.mine, /Relay mode/);

  const keptMine = dk.withItem(plan.gate, 'setting', 'relay1Name', 'Mine Side');
  assert.equal(keptMine.settings.relay1Name, 'Mine Side');
  const tookGate = dk.withItem(plan.gate, 'setting', 'relay1Name', 'Gate Side');
  assert.equal(tookGate.settings.relay1Name, 'Gate Side');
});

test(
  'series1812Adapter: G-10 revert preserves pending password edit & G-12 PUT /residents/:code edits 1812 resident',
  withStore(async (store) => {
    await dk.createUser(store, {
      username: 'admin',
      password: 'StrongTestPassword!1',
      email: 'admin@example.org',
      createdBy: 'setup',
      mustChangePassword: false,
    });
    const gateRecord = await dk.registerGate(
      store,
      {
        phoneNumber: '5550183',
        masterCode: '1234',
        dksUser: 'u',
        dksPassword: 'p',
        systemFamily: 'series1812',
        connType: 'dks_cellular',
      },
      'admin',
    );

    const base = makeValid1812Image();
    await dk.applyPull(store, '5550183', { [DATA1812_FILE]: base }, null, new Date());

    const gate: Gate = {
      ...gateRecord,
      role: 'admin',
      actor: 'admin',
      user: '',
      password: '',
      dir: '',
      masterCode: '1234',
    };
    const session = { user: 'admin', via: 'web' } as unknown as Session;
    const serial = <T>(_phone: string, fn: () => Promise<T>) => fn();
    const context = {
      store,
      serial,
      prefsOf: (phone: string) => dk.getPrefs(store, phone),
      capsOf: (g: Gate) => dk.capabilitiesFor(g, { enable1812Writes: true }),
      AREA_CODE_SETTINGS: ['10 Area Codes', '255 Area Codes'],
      areaCodesFallback: () => '255 Area Codes',
      GATE_CONFIG_KEYS: [],
      logged: () => () => {},
      objectField: () => null,
      openableRelaysFor: async () => [0, 1],
      config: { dks: { enable1812Writes: true } },
    } as unknown as ContextModule;
    const editing = createEditing(context);

    // G-10: Save a relay name change (creates history entry), then a password edit (secrets1812.json), then revert the relay name.
    const relayEdit = await editing.withHistory(
      session,
      gate,
      { summary: 'Rename relay 0' },
      async (ctx) => {
        const edited = must(
          applySettings1812(
            { [DATA1812_FILE]: must(must(ctx.beforeFiles)[DATA1812_FILE]) },
            { relay0Name: 'South Gate' },
          ).files[DATA1812_FILE],
        );
        ctx.afterFiles = { [DATA1812_FILE]: edited };
        ctx.afterMode = null;
        await dk.saveCacheFiles(ctx.tx, gate.phoneNumber, { [DATA1812_FILE]: edited }, null);
        return [200, { ok: true }];
      },
    );
    assert.equal(relayEdit[0], 200);
    const history = await dk.listHistory(store, gate.phoneNumber);
    const renameEvent = history.find((e) => e.summary === 'Rename relay 0');
    assert.ok(renameEvent);

    const cur = await dk.readCacheFiles(store, gate.phoneNumber);
    const withPw = must(
      applySettings1812({ [DATA1812_FILE]: must(cur[DATA1812_FILE]).data }, { password: 'newpw' })
        .files[DATA1812_FILE],
    );
    await dk.saveCacheFiles(store, gate.phoneNumber, { [DATA1812_FILE]: withPw }, null);

    const reverted = await editing.revertEvent(session, gate, String(renameEvent.id));
    assert.equal(reverted[0], 200);
    const afterRevert = await dk.readCacheFiles(store, gate.phoneNumber);
    const pwAfter = must(afterRevert[DATA1812_FILE])
      .data.subarray(PASSWORD_OFFSET, PASSWORD_OFFSET + PASSWORD_SIZE)
      .toString('latin1')
      .replace(/\0+$/, '');
    assert.equal(pwAfter, 'newpw');

    // G-12 / F-2 B + N-5: Edit a 1812 resident through PUT /residents/:code and verify notifyResidentCodeChanged.
    const notified: string[] = [];
    const routes = residentsRoutes({
      context,
      editing,
      mail: {
        notifyResidentCodeChanged: async (_phone: string, code: string) => {
          notified.push(code);
        },
        sendPortalBoundEmail: async () => {},
        sendResidentInvite: async () => {},
      },
    } as unknown as Modules);
    const putResident = routes.find(
      (r) => r.method === 'PUT' && r.pattern.endsWith('/residents/:code'),
    );
    assert.ok(putResident);
    const putRes = await putResident.handler({
      session,
      gate,
      params: { code: '24' },
      body: {
        name: 'Updated Two',
        phone: '555-0244',
        devType: 'access_code',
        deviceNumber: '54321',
      },
      req: {} as never,
      reply: {} as never,
      query: {},
    } as never);
    assert.ok(putRes);
    assert.equal(putRes[0], 200);
    assert.deepEqual(notified, ['24']);
    const updatedFiles = await dk.readCacheFiles(store, gate.phoneNumber);
    const rows = dk
      .getFamilyAdapter('series1812')
      .directory.parseDirectory(
        { [DATA1812_FILE]: must(updatedFiles[DATA1812_FILE]).data },
        null,
      ).rows;
    const row24 = rows.find((r) => r.directoryCode === '24');
    assert.ok(row24);
    assert.equal(row24.name, 'Updated Two');
    assert.equal(row24.phone, '555-0244');
    assert.equal(row24.devType, 'access_code');
    assert.equal(row24.entryCode, '54321');

    // N-5: Sending unpadded '123' on slot 0 holding '00123' must NOT fire notifyResidentCodeChanged.
    notified.length = 0;
    await putResident.handler({
      session,
      gate,
      params: { code: '01' },
      body: { entryCode: '123' },
      req: {} as never,
      reply: {} as never,
      query: {},
    } as never);
    await putResident.handler({
      session,
      gate,
      params: { code: '01' },
      body: { entryCode: '123' },
      req: {} as never,
      reply: {} as never,
      query: {},
    } as never);
    assert.deepEqual(notified, ['01']);
  }),
);

test(
  'series1812Adapter: N-1 Postgres applyPull rebase & unmodified zero-change plan',
  withStore(async (store) => {
    await dk.createUser(store, {
      username: 'admin',
      password: 'StrongTestPassword!1',
      email: 'admin@example.org',
      createdBy: 'setup',
      mustChangePassword: false,
    });
    await dk.registerGate(
      store,
      {
        phoneNumber: '5550184',
        masterCode: '1234',
        dksUser: 'u',
        dksPassword: 'p',
        systemFamily: 'series1812',
        connType: 'dks_cellular',
      },
      'admin',
    );

    const adapter = dk.getFamilyAdapter('series1812');
    const base = makeValid1812Image();
    await dk.applyPull(
      store,
      '5550184',
      { [DATA1812_FILE]: base },
      null,
      new Date('2026-12-01T10:00:00Z'),
    );

    // Unmodified working copy loaded from SQL carries systemFamily and produces zero rebase changes.
    const loadedUnmodified = await dk.loadWorkingState(store, '5550184');
    assert.equal(loadedUnmodified?.state.systemFamily, 'series1812');
    const baseDecoded = adapter.directory.decodeWorking({ [DATA1812_FILE]: base }, null);
    const unmodifiedPlan = dk.rebasePlan(
      baseDecoded,
      must(loadedUnmodified).state,
      baseDecoded,
      'series1812',
    );
    assert.equal(unmodifiedPlan.changes.length, 0, JSON.stringify(unmodifiedPlan.changes));
    assert.equal(unmodifiedPlan.conflicts.length, 0);

    // Save a local setting edit, then pull a new board image changing a different setting.
    const localEdit = must(
      applySettings1812({ [DATA1812_FILE]: base }, { relay0Name: 'Local Main' }).files[
        DATA1812_FILE
      ],
    );
    await dk.saveCacheFiles(store, '5550184', { [DATA1812_FILE]: localEdit }, null);

    const nextBoard = must(
      applySettings1812({ [DATA1812_FILE]: base }, { relay1Name: 'Board Side' }).files[
        DATA1812_FILE
      ],
    );
    const pullResult = await dk.applyPull(
      store,
      '5550184',
      { [DATA1812_FILE]: nextBoard },
      null,
      new Date('2026-12-01T11:00:00Z'),
    );
    assert.equal(pullResult.outcome, 'rebased');
    assert.equal(pullResult.notKept.length, 0);

    const afterPull = await dk.loadWorkingState(store, '5550184');
    assert.equal(afterPull?.state.settings.relay0Name, 'Local Main');
    assert.equal(afterPull?.state.settings.relay1Name, 'Board Side');
  }),
);

// Gates holding the valid image as their base, each with a working copy not yet edited.
async function seedSecretGates(store: dk.Store, phones: string[]): Promise<Buffer> {
  await dk.createUser(store, {
    username: 'admin',
    password: 'StrongTestPassword!1',
    email: 'admin@example.org',
    createdBy: 'setup',
    mustChangePassword: false,
  });
  const base = makeValid1812Image();
  for (const phone of phones) {
    await dk.registerGate(
      store,
      {
        phoneNumber: phone,
        masterCode: '1234',
        dksUser: 'u',
        dksPassword: 'p',
        systemFamily: 'series1812',
        connType: 'dks_cellular',
      },
      'admin',
    );
    await dk.applyPull(
      store,
      phone,
      { [DATA1812_FILE]: base },
      null,
      new Date('2026-12-01T10:00:00Z'),
    );
  }
  return base;
}

const withSettings = (image: Buffer, values: Record<string, string>): Buffer =>
  must(applySettings1812({ [DATA1812_FILE]: image }, values).files[DATA1812_FILE]);

// Saves `image` as the working copy and returns the bytes the working copy now holds (what a send would upload).
async function saveWorkingImage(store: dk.Store, phone: string, image: Buffer): Promise<Buffer> {
  await dk.saveCacheFiles(store, phone, { [DATA1812_FILE]: image }, null);
  return must((await dk.readCacheFiles(store, phone))[DATA1812_FILE]).data;
}

// The check pull of a send of `sentImage` (or a plain pull when `sentImage` is null).
function pullBoard(
  store: dk.Store,
  phone: string,
  board: Buffer,
  sentImage: Buffer | null,
  verified = true,
) {
  return dk.applyPull(
    store,
    phone,
    { [DATA1812_FILE]: board },
    null,
    new Date('2026-12-02T10:00:00Z'),
    sentImage ? { files: { [DATA1812_FILE]: sentImage }, mode: null, verified } : undefined,
  );
}

// The secrets the working copy holds on top of its base.
async function pendingSecrets(
  store: dk.Store,
  phone: string,
): Promise<Record<string, string> | null> {
  const base = must(must(await dk.readBaseFiles(store, phone)).files[DATA1812_FILE]);
  const work = must((await dk.readCacheFiles(store, phone))[DATA1812_FILE]).data;
  const dir = dk.getFamilyAdapter('series1812').directory;
  return dir.extractWorkingSecrets
    ? dir.extractWorkingSecrets({ [DATA1812_FILE]: base }, { [DATA1812_FILE]: work })
    : assert.fail('extractWorkingSecrets missing');
}

test(
  'series1812Adapter: a verified send clears its secret, and a secret edited during the send stays on the new base',
  withStore(async (store) => {
    const [clean, edited] = ['5550191', '5550192'];
    const base = await seedSecretGates(store, [clean, edited]);
    const sentImage = withSettings(base, { password: 'abc123' });

    // Something else is edited during the send: the password is cleared, the other edit stays.
    const sentClean = await saveWorkingImage(store, clean, sentImage);
    await saveWorkingImage(store, clean, withSettings(sentImage, { relay1Name: 'Back Gate' }));
    const cleared = await pullBoard(store, clean, sentImage, sentClean);
    assert.equal(cleared.outcome, 'rebased');
    assert.deepEqual(cleared.notKept, []);
    assert.equal(await pendingSecrets(store, clean), null);
    assert.equal((await dk.loadWorkingState(store, clean))?.state.settings.relay1Name, 'Back Gate');
    assert.equal((await dk.cacheStatus(store, clean)).edited, true);

    const sentEdited = await saveWorkingImage(store, edited, sentImage);
    await saveWorkingImage(store, edited, withSettings(sentImage, { password: 'def456' }));
    const kept = await pullBoard(store, edited, sentImage, sentEdited);
    assert.equal(kept.outcome, 'rebased');
    assert.deepEqual(kept.notKept, []);
    assert.deepEqual(await pendingSecrets(store, edited), { password: 'def456' });
  }),
);

test(
  'series1812Adapter: a secret put back to its pre-send value during a verified send is carried as that value',
  withStore(async (store) => {
    const phone = '5550193';
    const base = await seedSecretGates(store, [phone]);
    const sentImage = withSettings(base, { password: 'abc123' });
    const sentWorking = await saveWorkingImage(store, phone, sentImage);
    await saveWorkingImage(store, phone, base);
    const result = await pullBoard(store, phone, sentImage, sentWorking);
    assert.equal(result.outcome, 'rebased');
    assert.deepEqual(await pendingSecrets(store, phone), { password: 'secret' });
    assert.equal((await dk.cacheStatus(store, phone)).edited, true);
  }),
);

test(
  'series1812Adapter: after an unverified send, a secret the board did not take stays unsent and one the board changed itself is not kept',
  withStore(async (store) => {
    const [untaken, changed, same] = ['5550194', '5550195', '5550196'];
    const base = await seedSecretGates(store, [untaken, changed, same]);
    const sentImage = withSettings(base, { password: 'abc123' });
    const sentUntaken = await saveWorkingImage(store, untaken, sentImage);
    const sentChanged = await saveWorkingImage(store, changed, sentImage);
    const sentSame = await saveWorkingImage(store, same, sentImage);

    // The board took something else of the gate's own and kept its old password.
    const kept = await pullBoard(
      store,
      untaken,
      withSettings(base, { relay1Name: 'Board Side' }),
      sentUntaken,
      false,
    );
    assert.equal(kept.outcome, 'rebased');
    assert.deepEqual(kept.notKept, []);
    assert.deepEqual(await pendingSecrets(store, untaken), { password: 'abc123' });

    // The board holds a password that is neither the old one nor the sent one.
    const board = withSettings(base, { password: 'ghi789' });
    const lost = await pullBoard(store, changed, board, sentChanged, false);
    assert.deepEqual(
      lost.notKept.map((item) => [item.kind, item.key, item.error]),
      [['setting', 'password', 'secret changed at the gate']],
    );
    assert.equal(await pendingSecrets(store, changed), null);

    // The working copy was edited during the send to the very value the board holds: nothing is lost or pending.
    await saveWorkingImage(store, same, board);
    const agreed = await pullBoard(store, same, board, sentSame, false);
    assert.deepEqual(agreed.notKept, []);
    assert.equal(await pendingSecrets(store, same), null);
  }),
);

test(
  'series1812Adapter: a normal pull keeps a pending secret, or reports it when the gate changed it',
  withStore(async (store) => {
    const [kept, changed] = ['5550197', '5550198'];
    const base = await seedSecretGates(store, [kept, changed]);
    const edited = withSettings(base, { password: 'abc123' });
    await saveWorkingImage(store, kept, edited);
    await saveWorkingImage(store, changed, edited);

    const keptPull = await pullBoard(
      store,
      kept,
      withSettings(base, { relay1Name: 'Board Side' }),
      null,
    );
    assert.equal(keptPull.outcome, 'rebased');
    assert.deepEqual(keptPull.notKept, []);
    assert.deepEqual(await pendingSecrets(store, kept), { password: 'abc123' });

    const changedPull = await pullBoard(
      store,
      changed,
      withSettings(base, { password: 'ghi789' }),
      null,
    );
    assert.deepEqual(
      changedPull.notKept.map((item) => item.key),
      ['password'],
    );
    assert.equal(await pendingSecrets(store, changed), null);
  }),
);

test(
  'series1812Adapter: a dropped pull counts the pending secrets the gate does not hold, and not the ones it already holds',
  withStore(async (store) => {
    const [absent, held] = ['5550199', '5550200'];
    const base = await seedSecretGates(store, [absent, held]);
    const edited = withSettings(base, { password: 'abc123' });
    await saveWorkingImage(store, absent, edited);
    await saveWorkingImage(store, held, edited);
    // A board whose directory code byte is corrupt can't be edited, so the pull is dropped.
    const locked = (image: Buffer): Buffer => {
      const copy = Buffer.from(image);
      copy[slotOffset1812(0) + RESIDENT_DIR_CODE_OFF] = 9;
      return copy;
    };

    const lost = await pullBoard(store, absent, locked(base), null);
    assert.equal(lost.outcome, 'dropped');
    assert.equal(lost.dropped?.count, 1);

    const agreed = await pullBoard(store, held, locked(edited), null);
    assert.equal(agreed.outcome, 'dropped');
    assert.equal(agreed.dropped?.count, 0);
  }),
);

test(
  'series1812Adapter: N-3 buildAccessAudit detects dormant 1812 card and transmitter holders',
  withStore(async (store) => {
    await dk.createUser(store, {
      username: 'admin',
      password: 'StrongTestPassword!1',
      email: 'admin@example.org',
      createdBy: 'setup',
      mustChangePassword: false,
    });
    await dk.registerGate(
      store,
      {
        phoneNumber: '5550185',
        masterCode: '1234',
        dksUser: 'u',
        dksPassword: 'p',
        systemFamily: 'series1812',
        connType: 'dks_cellular',
      },
      'admin',
    );
    await dk.applyPull(
      store,
      '5550185',
      { [DATA1812_FILE]: makeValid1812Image() },
      null,
      new Date('2026-12-01T10:00:00Z'),
    );

    // Record a card 42001 admit 10 days ago (inside 30-day window); transmitter 9001 has no events.
    const now = new Date('2026-12-15T12:00:00Z');
    const rcv = Buffer.alloc(5 + 13, 0xff);
    rcv[0] = 0;
    rcv.writeUInt16LE(1, 1);
    rcv.writeUInt16LE(1, 3);
    rcv[5 + 0] = 12; // Dec
    rcv[5 + 1] = 5; // 5th (10 days before now)
    rcv[5 + 2] = 30; // min
    rcv[5 + 3] = 10; // hour 24
    rcv[5 + 4] = 0; // dirCode
    rcv[5 + 5] = 0; // reserved
    rcv[5 + 6] = 42001 & 0xff;
    rcv[5 + 7] = (42001 >> 8) & 0xff;
    rcv[5 + 8] = (42001 >> 16) & 0xff;
    rcv[5 + 9] = 0x1b; // Card Admit
    rcv[5 + 10] = 0x80; // relay 0
    const merged = await dk.mergeTransactions(store, '5550185', rcv, now, {
      systemFamily: 'series1812',
    });
    assert.equal(merged.added, 1);

    const audit = await buildAccessAudit(store, '5550185', { days: 30, now: now.getTime() });
    assert.equal(
      audit.dormantCards.some((card) => card.cardNumber === '42001'),
      false,
    );
    assert.ok(
      audit.dormantCards.some(
        (card) => card.cardNumber === '9001' && card.directoryCode === 'dev-51',
      ),
    );
    assert.equal(
      audit.dormant.some((entry) => entry.directoryCode === '24'),
      false,
    );
  }),
);

test(
  'series1812Adapter: working copy save, diff, secrets isolation, and revert via gate-cache',
  withStore(async (store) => {
    await dk.createUser(store, {
      username: 'admin',
      password: 'StrongTestPassword!1',
      email: 'admin@example.org',
      createdBy: 'setup',
      mustChangePassword: false,
    });
    await dk.registerGate(
      store,
      {
        phoneNumber: '5550182',
        masterCode: '1234',
        dksUser: 'u',
        dksPassword: 'p',
        systemFamily: 'series1812',
        connType: 'dks_cellular',
      },
      'admin',
    );

    const base = makeValid1812Image();
    await dk.applyPull(store, '5550182', { [DATA1812_FILE]: base }, null, new Date());
    const ws0 = await dk.loadWorkingState(store, '5550182');
    assert.equal(ws0?.baseOk, true);

    const edited = must(
      applySettings1812({ [DATA1812_FILE]: base }, { relay0Name: 'North Gate', password: 'newpw' })
        .files[DATA1812_FILE],
    );
    await dk.saveCacheFiles(store, '5550182', { [DATA1812_FILE]: edited }, null);
    const ws = await dk.loadWorkingState(store, '5550182');
    assert.equal(ws?.state.settings.relay0Name, 'North Gate');
    assert.equal('password' in (ws?.state.settings ?? {}), false);

    const loaded1 = await dk.readCacheFiles(store, '5550182');
    const rebuilt = loaded1[DATA1812_FILE]?.data;
    assert.ok(rebuilt);
    assert.equal(rebuilt.equals(edited), true);

    const adapter = dk.getFamilyAdapter('series1812');
    const diff = dk.diffStates(
      adapter.directory.decodeWorking({ [DATA1812_FILE]: base }, null),
      adapter.directory.decodeWorking({ [DATA1812_FILE]: edited }, null),
    );
    const undone = dk.undoValues(
      adapter.directory.decodeWorking({ [DATA1812_FILE]: edited }, null),
      must(diff),
    );
    assert.ok(undone);
    assert.equal(undone.settings.relay0Name, 'Main Gate');
  }),
);

test('series1812Adapter: N3-3 pulled duplicate device round-trips cleanly and DirCode anomaly preserves byte while failing checkRoundTrip', () => {
  const adapter = dk.getFamilyAdapter('series1812');
  // Hand-built image with card 42001 assigned to both slot 0 (01) and slot 23 (24).
  const dupBuf = Buffer.from(makeValid1812Image());
  dupBuf.copy(
    dupBuf,
    slotOffset1812(0) + RESIDENT_DEVICE_OFF - 1,
    slotOffset1812(23) + RESIDENT_DEVICE_OFF - 1,
    slotOffset1812(23) + RESIDENT_DEVICE_OFF + 3,
  );
  const rt = adapter.directory.checkRoundTrip({ [DATA1812_FILE]: dupBuf }, null);
  assert.equal(rt.ok, true, JSON.stringify(rt.problems));
  const rb = adapter.directory.checkRebuild({ [DATA1812_FILE]: dupBuf }, null);
  assert.equal(rb.ok, true, JSON.stringify(rb.problems));
  const state = adapter.directory.decodeWorking({ [DATA1812_FILE]: dupBuf }, null);
  const built = adapter.directory.buildFiles({ [DATA1812_FILE]: dupBuf }, null, state);
  assert.equal(must(built[DATA1812_FILE]).equals(dupBuf), true);

  // User edit path remains strict against creating a duplicate device.
  assert.throws(
    () =>
      addEntry1812(makeValid1812Image(), {
        slotIndex: 2,
        name: 'Dup User',
        devType: 'card',
        deviceNumber: '42001',
      }),
    hasHttpStatus(409),
  );

  // DirCode anomaly still fails checkRoundTrip (baseOk: false) and buildFiles preserves the pulled dirCodeByte.
  const badDir = Buffer.from(makeValid1812Image());
  badDir[slotOffset1812(23) + RESIDENT_DIR_CODE_OFF] = 1;
  assert.equal(adapter.directory.checkRoundTrip({ [DATA1812_FILE]: badDir }, null).ok, false);
  const badState = adapter.directory.decodeWorking({ [DATA1812_FILE]: badDir }, null);
  const rebuiltBad = adapter.directory.buildFiles({ [DATA1812_FILE]: badDir }, null, badState);
  assert.equal(must(rebuiltBad[DATA1812_FILE])[slotOffset1812(23) + RESIDENT_DIR_CODE_OFF], 1);
});

test('series1812Adapter: A-2 rebasing a new resident into a stale empty slot overwrites stale bytes cleanly', () => {
  const adapter = dk.getFamilyAdapter('series1812');
  const base = Buffer.from(makeValid1812Image());
  // Slot 5 is empty (DevType = 0xFF, DirCode = 0x00) with stale non-FF name bytes.
  const staleOff = slotOffset1812(5);
  base.fill(0xff, staleOff, staleOff + 0x29);
  writeAscii1812(base, staleOff, 15, 'STALE', 0x00);
  base[staleOff + RESIDENT_DIR_CODE_OFF] = 0x00;

  const working = adapter.directory.decodeWorking({ [DATA1812_FILE]: base }, null);
  working.residents.push({
    directoryCode: '06',
    name: 'New',
    type: 'Resident',
    hidden: false,
    areaCode: '',
    phone: '',
    entryCode: '',
    securityLevel: '',
    floor: '',
    elevatorRef: '',
    entryOffset: staleOff,
    recordOffset: staleOff,
    slotIndex: 5,
    dirCodeByte: 6,
    deviceOnly: false,
    devType: '',
    deviceNumber: '',
    timeZones: [],
    relayMode: 'momentary',
  });

  const built = must(
    adapter.directory.buildFiles({ [DATA1812_FILE]: base }, null, working)[DATA1812_FILE],
  );
  const rows = adapter.directory.decodeWorking({ [DATA1812_FILE]: built }, null).residents;
  const added = must(rows.find((r) => r.slotIndex === 5));
  assert.equal(added.name, 'New');
  assert.equal(added.dirCodeByte, 6);
  const rt = adapter.directory.checkRoundTrip({ [DATA1812_FILE]: built }, null);
  assert.equal(rt.ok, true, JSON.stringify(rt.problems));
});
