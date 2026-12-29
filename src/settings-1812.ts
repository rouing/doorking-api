/**
 * @module src/settings-1812
 *
 * DoorKing 1812 Access Plus board settings codec across all 12 setting groups.
 * Maps `data1812.bin` bytes using `src/board-1812.ts` primitives, emits `GateSetting[]`
 * rows with Section 3.2 UI metadata (`kind`, `min`, `max`, `maxLength`, `options`,
 * `minFwRev`, `maxFwRev`, `help`), masks secrets (`masterCode`, `password`, `dslPassword`),
 * enforces relay tone uniqueness (HTTP 409) and firmware compatibility gates, and preserves
 * all untouched bytes verbatim from the input buffer.
 */
import {
  ACCOUNT_NAME_OFFSET,
  ACCOUNT_NAME_SIZE,
  ACTIVE_FC_OFFSET,
  ALLOW_TT_OFFSET,
  ANSWER_IN_OFFSET,
  ANSWER_ON_RINGS_OFFSET,
  assertData1812,
  blockMap1812,
  CALL_FORWARD_BEGIN_OFFSET,
  CALL_FORWARD_DAYS_OFFSET,
  CALL_FORWARD_END_OFFSET,
  CALL_FORWARD_NAME_OFFSET,
  CALL_FORWARD_NAME_SIZE,
  CALL_FORWARD_NUMBER_OFFSET,
  CALL_FORWARD_NUMBER_SIZE,
  CALL_FORWARD_OFFSET,
  CALLER_ID_ENABLED_OFFSET,
  CALLER_ID_NUMBER_OFFSET,
  CALLER_ID_NUMBER_SIZE,
  CALLER_ID_TEXT_OFFSET,
  CALLER_ID_TEXT_SIZE,
  CALL_WAITING_OFFSET,
  CONFIGURE_TBL_OFFSET,
  DATA1812_FILE,
  DATA1812_FILL_BYTE,
  decodeBool1812,
  decodeCellPass1812,
  decodeDayMask1812,
  decodeDevType1812,
  decodeInvertedBool1812,
  decodeMasterCode1812,
  decodeTalkTime1812,
  decodeTroubleshooting1812,
  decodeTzMorh1812,
  DEV_NOTIFY_COUNT,
  DEV_NOTIFY_OFFSET,
  DEV_NOTIFY_STRIDE,
  DIAL_AFTER_OFFSET,
  DND_BEGIN_OFFSET,
  DND_DAYS_OFFSET,
  DND_END_OFFSET,
  DND_OFFSET,
  DOUBLE_RING_OFFSET,
  DSL_PASSWORD_OFFSET,
  DSL_PASSWORD_SIZE,
  DSL_USER_ID_OFFSET,
  DSL_USER_ID_SIZE,
  EMAIL_ADDRESS_OFFSET,
  EMAIL_AUTH_OFFSET,
  EMAIL_DNS1_OFFSET,
  EMAIL_DSBL_OFFSET,
  EMAIL_NAME_OFFSET,
  EMAIL_OTHER_OFFSET,
  EMAIL_SMTP_OFFSET,
  EMAIL_SMTP_PORT_OFFSET,
  EMAIL_TEXT_SIZE,
  EMPTY_UINT16_1812,
  encodeBool1812,
  encodeCellPass1812,
  encodeDayMask1812,
  encodeDevType1812,
  encodeInvertedBool1812,
  encodeTalkTime1812,
  encodeTzMorh1812,
  EXPANSION_RELAY_COUNT_OFFSET,
  FACILITY_CODE_COUNT,
  FACILITY_CODE_OFFSET,
  FLASH_CODE_BEGIN_MONTH_OFF,
  FLASH_CODE_COUNT,
  FLASH_CODE_DEV_TYPE_OFF,
  FLASH_CODE_END_MONTH_OFF,
  FLASH_CODE_NAME_SIZE,
  FLASH_CODE_STRIDE,
  FLASH_CODE_TZ_MORH_OFF,
  FLASH_CODES_OFFSET,
  formatDeviceNumber1812,
  formatRelayMask1812,
  GMT_OFFSET_OFFSET,
  HANG_UP_OFFSET,
  HOLD_OPEN_COUNT,
  HOLD_OPEN_OFFSET,
  HOLD_OPEN_STRIDE,
  HOLIDAY_COUNT,
  HOLIDAY_MONTH_OFF,
  HOLIDAY_NAME_SIZE,
  HOLIDAY_STRIDE,
  HOLIDAY_YEAR_OFF,
  HOLIDAYS_OFFSET,
  INTERCOM_MODE_OFFSET,
  isDevType1812,
  MASTER_CODE_NEEDED_OFFSET,
  MASTER_CODE_OFFSET,
  MASTER_CODE_SIZE,
  NUMBER_RINGS_OFFSET,
  OVERRIDE_SEC_OFFSET,
  parseDeviceNumber1812,
  parseRelayMask1812,
  PASSWORD_OFFSET,
  PASSWORD_SIZE,
  PHONE_DARH_OFFSET,
  PHONE_DARH_SIZE,
  readAscii1812,
  readIpv41812,
  readTimeRange1812,
  readUint24LE,
  REBOOT_REQUIRED_OFFSET,
  RELAY_COUNT,
  RELAY_HOLD_1HR_OFF,
  RELAY_HOLD_OFF,
  RELAY_MOMENTARY_OFF,
  RELAY_NAME_SIZE,
  RELAY_RELEASE_OFF,
  RELAY_STRIDE,
  RELAY_TIME_OFF,
  RELAY_TONE_NONE,
  RELAYS_OFFSET,
  scalarInputText1812,
  SERIES1812_BUILT_IN_RELAYS,
  SHARED_OFFSET,
  SLAVE_MODE_OFFSET,
  STRIKE_TIME_MIN_OFFSET,
  STRIKE_TIME_TRIES_OFFSET,
  SYSTEM_ATT_NUM_OFFSET,
  SYSTEM_PHONE_NUM_OFFSET,
  SYSTEM_PHONE_NUM_SIZE,
  TALK_TIME_OFFSET,
  TCP_SUPPORT_OFFSET,
  TIME_ZONE_COUNT,
  TIME_ZONE_STRIDE,
  TIME_ZONES_OFFSET,
  TROUBLESHOOTING_OFFSET,
  TX_NOTIFY_COUNT,
  TX_NOTIFY_OFFSET,
  writeAscii1812,
  writeIpv41812,
  writeTimeRange1812,
  writeUint24LE,
} from './board-1812.ts';
import { EVENT_TABLE_1812 } from './board-1812-events.ts';
import { httpError } from './errors.ts';
import type { FamilyApplySettingsResult } from './families/types.ts';
import type { GateSetting } from './gate-settings.ts';
import { pad2 } from './shared.ts';
import type {
  BoardFiles,
  BoardInfo,
  BoardNotice,
  GateSettingKind,
  GateSettingOption,
} from './types.ts';

export const SETTING_GROUPS_1812 = [
  'General',
  'Relays',
  'Time Zones',
  'Hold Open',
  'Call Forward',
  'Do Not Disturb',
  'Holidays',
  'Facility Codes',
  'Flash Codes',
  'Board Email',
  'Email Notifications',
  'Troubleshooting',
] as const;

export const SECRET_SETTING_KEYS_1812 = ['masterCode', 'password', 'dslPassword'] as const;
export const RELAY_NAME_KEYS_1812 = Array.from({ length: RELAY_COUNT }, (_, i) => `relay${i}Name`);

const BULLET = '•';
const ALL_BULLETS_RE = /^•+$/;
const TONE_OPTIONS: GateSettingOption[] = [
  { value: '', label: 'None' },
  ...Array.from({ length: 10 }, (_, i) => ({ value: String(i), label: String(i) })),
];
const TCP_OPTIONS: GateSettingOption[] = [
  { value: '1', label: 'TCP' },
  { value: '0', label: 'UDP' },
];
// DoorKing database description of CallFrwrd: "0, 1 or 2 (CForward off, allways,according table)".
const CALL_FORWARD_OPTIONS: GateSettingOption[] = [
  { value: '0', label: 'Off' },
  { value: '1', label: 'Always' },
  { value: '2', label: 'Scheduled' },
];
// Byte 0x00 = email enabled, 0x01/0xFF = disabled (see build1812ModelNumber in src/gate-pull.ts, plans/logs/1812-support-wave-3.md G3-3); not yet tested on a real board.
const EMAIL_DSBL_OPTIONS: GateSettingOption[] = [
  { value: '0', label: 'Email enabled' },
  { value: '1', label: 'Email disabled' },
];
const RELAY_MODE_OPTIONS: GateSettingOption[] = [
  { value: 'momentary', label: 'Momentary' },
  { value: 'hold', label: 'Hold' },
];
const TONE_FIELDS = [
  { suffix: 'ToneMomentary', label: 'momentary tone', off: RELAY_MOMENTARY_OFF },
  { suffix: 'ToneHold', label: 'hold tone', off: RELAY_HOLD_OFF },
  { suffix: 'ToneRelease', label: 'release tone', off: RELAY_RELEASE_OFF },
  { suffix: 'ToneHold1Hour', label: '1-hour hold tone', off: RELAY_HOLD_1HR_OFF },
] as const;

const FW20_WARNING =
  'Firmware revision above 20 detected; verify board compatibility before writing.';

interface SettingDef1812 {
  key: string;
  group: (typeof SETTING_GROUPS_1812)[number];
  name: string;
  offset: number;
  size: number;
  kind: GateSettingKind;
  editable: boolean;
  secret?: boolean;
  maxLength?: number;
  min?: number;
  max?: number;
  options?: GateSettingOption[];
  minFwRev?: number;
  maxFwRev?: number;
  help?: string;
  note?: string;
  decode: (buf: Buffer) => string;
  encode?: (buf: Buffer, value: string) => void;
}

const boolText = (value: boolean): string => (value ? 'Yes' : 'No');
const maskSecret = (value: string): string => (value ? BULLET.repeat(value.length) : '');

function data1812Buffer(files: BoardFiles): Buffer {
  const buf = files[DATA1812_FILE];
  assertData1812(buf);
  return buf;
}

function parseBoolText(value: string, label: string): boolean {
  const normalized = value.trim().toLowerCase();
  if (normalized === 'yes' || normalized === 'true' || normalized === '1' || normalized === 'on')
    return true;
  if (normalized === 'no' || normalized === 'false' || normalized === '0' || normalized === 'off')
    return false;
  throw httpError(`${label} must be Yes or No.`, 400);
}

function parseIntInRange(value: string, min: number, max: number, label: string): number {
  const trimmed = value.trim();
  if (!/^-?\d+$/.test(trimmed))
    throw httpError(`${label} must be an integer between ${min} and ${max}.`, 400);
  const num = Number(trimmed);
  if (!Number.isInteger(num) || num < min || num > max) {
    throw httpError(`${label} must be between ${min} and ${max}.`, 400);
  }
  return num;
}

function parseOptionalIntInRange(
  value: string,
  min: number,
  max: number,
  label: string,
): number | null {
  if (value.trim() === '') return null;
  return parseIntInRange(value, min, max, label);
}

function decodeDate1812(buf: Buffer, offset: number): string {
  const month = buf[offset];
  const day = buf[offset + 1];
  if (month === undefined || day === undefined) return '';
  if (month === DATA1812_FILL_BYTE || day === DATA1812_FILL_BYTE) return '';
  if (month < 1 || month > 12 || day < 1 || day > 31) return '';
  return `${pad2(month)}-${pad2(day)}`;
}

function writeDate1812(buf: Buffer, offset: number, value: string, label: string): void {
  const trimmed = value.trim();
  if (!trimmed) {
    buf[offset] = DATA1812_FILL_BYTE;
    buf[offset + 1] = DATA1812_FILL_BYTE;
    return;
  }
  const match = /^(\d{2})-(\d{2})$/.exec(trimmed);
  if (!match) throw httpError(`${label} must be MM-DD or blank.`, 400);
  const month = Number(match[1]);
  const day = Number(match[2]);
  if (month < 1 || month > 12 || day < 1 || day > 31) {
    throw httpError(`${label} must be a valid MM-DD date.`, 400);
  }
  buf[offset] = month;
  buf[offset + 1] = day;
}

function decodeDevice1812(buf: Buffer, offset: number): string {
  const devType = decodeDevType1812(buf[offset] ?? 0xff);
  if (!devType) return '';
  const num = readUint24LE(buf, offset + 1);
  if (num === null) return '';
  return `${devType}:${formatDeviceNumber1812(devType, num)}`;
}

function writeDevice1812(buf: Buffer, offset: number, value: string, label: string): void {
  const trimmed = value.trim();
  if (!trimmed) {
    buf.fill(DATA1812_FILL_BYTE, offset, offset + 4);
    return;
  }
  const colon = trimmed.indexOf(':');
  if (colon <= 0) throw httpError(`${label} must be <devType>:<deviceNumber> or blank.`, 400);
  const typeText = trimmed.slice(0, colon).trim();
  const numText = trimmed.slice(colon + 1).trim();
  if (!isDevType1812(typeText)) {
    throw httpError(`${label} has unknown device type "${typeText}".`, 400);
  }
  const num = parseDeviceNumber1812(typeText, numText);
  buf[offset] = encodeDevType1812(typeText);
  writeUint24LE(buf, offset + 1, num);
}

function decodeTone1812(byte: number): string {
  if (byte === RELAY_TONE_NONE || byte === DATA1812_FILL_BYTE) return '';
  return byte <= 9 ? String(byte) : '';
}

function encodeTone1812(value: string, label: string): number {
  const trimmed = value.trim();
  if (!trimmed) return RELAY_TONE_NONE;
  if (!/^[0-9]$/.test(trimmed))
    throw httpError(`${label} must be a digit 0-9 or blank for none.`, 400);
  return Number(trimmed);
}

function writeTalkTimeText(buf: Buffer, value: string): void {
  const trimmed = value.trim();
  const match = /^(\d{1,2}):([0-5]\d)$/.exec(trimmed);
  if (!match) throw httpError('Talk time must be m:ss from 0:10 to 4:15 (e.g. 1:00).', 400);
  const minutes = Number(match[1]);
  const seconds = Number(match[2]);
  buf[TALK_TIME_OFFSET] = encodeTalkTime1812(minutes, seconds);
}

function asciiField(
  key: string,
  group: SettingDef1812['group'],
  name: string,
  offset: number,
  size: number,
  opts: Partial<
    Pick<SettingDef1812, 'editable' | 'secret' | 'help' | 'note' | 'minFwRev' | 'maxFwRev'>
  > = {},
): SettingDef1812 {
  const editable = opts.editable ?? true;
  return {
    key,
    group,
    name,
    offset,
    size,
    kind: 'text',
    editable,
    secret: opts.secret,
    maxLength: size,
    help: opts.help,
    note: opts.note,
    minFwRev: opts.minFwRev,
    maxFwRev: opts.maxFwRev,
    decode: (buf) => readAscii1812(buf, offset, size),
    encode: editable
      ? (buf, value) => {
          if (value.length > size)
            throw httpError(`${name} cannot exceed ${size} characters.`, 400);
          writeAscii1812(buf, offset, size, value);
        }
      : undefined,
  };
}

function boolField(
  key: string,
  group: SettingDef1812['group'],
  name: string,
  offset: number,
  opts: { inverted?: boolean; editable?: boolean; minFwRev?: number; help?: string } = {},
): SettingDef1812 {
  const editable = opts.editable ?? true;
  const inverted = opts.inverted ?? false;
  return {
    key,
    group,
    name,
    offset,
    size: 1,
    kind: 'bool',
    editable,
    minFwRev: opts.minFwRev,
    help: opts.help,
    decode: (buf) =>
      boolText(
        inverted ? decodeInvertedBool1812(buf[offset] ?? 0) : decodeBool1812(buf[offset] ?? 0),
      ),
    encode: editable
      ? (buf, value) => {
          const flag = parseBoolText(value, name);
          buf[offset] = inverted ? encodeInvertedBool1812(flag) : encodeBool1812(flag);
        }
      : undefined,
  };
}

function byteNumberField(
  key: string,
  group: SettingDef1812['group'],
  name: string,
  offset: number,
  min: number,
  max: number,
  opts: {
    editable?: boolean;
    decode?: (byte: number) => string;
    allowBlank?: boolean;
    help?: string;
    note?: string;
  } = {},
): SettingDef1812 {
  const editable = opts.editable ?? true;
  return {
    key,
    group,
    name,
    offset,
    size: 1,
    kind: 'number',
    editable,
    min,
    max,
    help: opts.help,
    note: opts.note,
    decode: (buf) => {
      const b = buf[offset] ?? 0;
      return opts.decode ? opts.decode(b) : String(b);
    },
    encode: editable
      ? (buf, value) => {
          if (opts.allowBlank) {
            const parsed = parseOptionalIntInRange(value, min, max, name);
            buf[offset] = parsed === null ? 0 : parsed;
            return;
          }
          buf[offset] = parseIntInRange(value, min, max, name);
        }
      : undefined,
  };
}

function isBlankRange(buf: Buffer, offset: number, length: number): boolean {
  const end = offset + length;
  for (let i = offset; i < end; i++) {
    if (buf[i] !== 0xff) return false;
  }
  return true;
}

function daysAndHolidayFields(
  prefix: string,
  group: SettingDef1812['group'],
  label: string,
  offset: number,
  isBlank?: (buf: Buffer) => boolean,
): SettingDef1812[] {
  const decode = (buf: Buffer) =>
    isBlank?.(buf) ? { days: '-------', holiday: false } : decodeDayMask1812(buf[offset] ?? 0);
  return [
    {
      key: `${prefix}Days`,
      group,
      name: `${label} days`,
      offset,
      size: 1,
      kind: 'dayMask',
      editable: true,
      decode: (buf) => decode(buf).days,
      encode: (buf, value) => {
        const currentHoliday = decode(buf).holiday;
        buf[offset] = encodeDayMask1812(value, currentHoliday);
      },
    },
    {
      key: `${prefix}Holiday`,
      group,
      name: `${label} holiday`,
      offset,
      size: 1,
      kind: 'bool',
      editable: true,
      decode: (buf) => boolText(decode(buf).holiday),
      encode: (buf, value) => {
        const currentDays = decode(buf).days;
        buf[offset] = encodeDayMask1812(currentDays, parseBoolText(value, `${label} holiday`));
      },
    },
  ];
}

function scheduleGroupFields(
  prefix: string,
  group: 'Time Zones' | 'Hold Open',
  label: string,
  baseOffset: number,
): SettingDef1812[] {
  const isBlank = (buf: Buffer) => isBlankRange(buf, baseOffset, 5);
  return [
    boolField(`${prefix}Active`, group, `${label} active`, baseOffset),
    {
      key: `${prefix}Time`,
      group,
      name: `${label} time`,
      offset: baseOffset + 1,
      size: 4,
      kind: 'timeRange',
      editable: true,
      decode: (buf) => readTimeRange1812(buf, baseOffset + 1, baseOffset + 3),
      encode: (buf, value) => writeTimeRange1812(buf, baseOffset + 1, baseOffset + 3, value),
    },
    ...daysAndHolidayFields(prefix, group, label, baseOffset + 5, isBlank),
    {
      key: `${prefix}Relays`,
      group,
      name: `${label} relays`,
      offset: baseOffset + 6,
      size: 1,
      kind: 'relayMask',
      editable: true,
      decode: (buf) => (isBlank(buf) ? '' : formatRelayMask1812(buf[baseOffset + 6] ?? 0)),
      encode: (buf, value) => {
        buf[baseOffset + 6] = parseRelayMask1812(value);
      },
    },
  ];
}

function buildFieldDefs(): SettingDef1812[] {
  const fields: SettingDef1812[] = [
    // 1. General
    {
      key: 'masterCode',
      group: 'General',
      name: 'Master Code',
      offset: MASTER_CODE_OFFSET,
      size: MASTER_CODE_SIZE,
      kind: 'text',
      editable: false,
      secret: true,
      maxLength: 4,
      help: 'Update Master Code in Gate Login settings.',
      decode: (buf) => decodeMasterCode1812(buf),
    },
    byteNumberField('configVersionNo', 'General', 'Board version', CONFIGURE_TBL_OFFSET, 0, 255, {
      editable: false,
    }),
    byteNumberField(
      'configMinorVerNo',
      'General',
      'Board minor version',
      CONFIGURE_TBL_OFFSET + 1,
      0,
      255,
      { editable: false },
    ),
    byteNumberField(
      'configSwRevLetter',
      'General',
      'Software revision byte',
      CONFIGURE_TBL_OFFSET + 2,
      0,
      255,
      { editable: false },
    ),
    byteNumberField(
      'configHwVersion',
      'General',
      'Hardware version',
      CONFIGURE_TBL_OFFSET + 3,
      0,
      255,
      { editable: false },
    ),
    byteNumberField(
      'configHwRevLetter',
      'General',
      'Hardware revision byte',
      CONFIGURE_TBL_OFFSET + 4,
      0,
      255,
      { editable: false },
    ),
    boolField('doubleRing', 'General', 'Double ring', DOUBLE_RING_OFFSET),
    boolField('callWaiting', 'General', 'Call waiting', CALL_WAITING_OFFSET),
    boolField('speakerDuringDialing', 'General', 'Speaker during dialing', ALLOW_TT_OFFSET, {
      minFwRev: 12,
      help: 'Firmware revision 12 or newer is required to turn Speaker during dialing off.',
    }),
    byteNumberField('dialAfter', 'General', 'Dial after', DIAL_AFTER_OFFSET, 0, 255),
    asciiField('phoneDarh', 'General', 'DARH phone number', PHONE_DARH_OFFSET, PHONE_DARH_SIZE),
    {
      key: 'talkTime',
      group: 'General',
      name: 'Talk time',
      offset: TALK_TIME_OFFSET,
      size: 1,
      kind: 'text',
      editable: true,
      maxLength: 5,
      help: 'Format m:ss from 0:10 to 4:15.',
      decode: (buf) => decodeTalkTime1812(buf[TALK_TIME_OFFSET] ?? 0).text,
      encode: (buf, value) => writeTalkTimeText(buf, value),
    },
    byteNumberField('numberRings', 'General', 'Number of rings', NUMBER_RINGS_OFFSET, 2, 9, {
      decode: (byte) => (byte >= 100 ? '3' : String(byte)),
    }),
    byteNumberField('hangUp', 'General', 'Hang up', HANG_UP_OFFSET, 0, 9, {
      decode: (byte) => (byte >= 10 ? '0' : String(byte)),
    }),
    byteNumberField('overrideSec', 'General', 'Override seconds', OVERRIDE_SEC_OFFSET, 0, 255),
    byteNumberField('answerIn', 'General', 'Answer in', ANSWER_IN_OFFSET, 0, 255),
    byteNumberField('answerOnRings', 'General', 'Answer on rings', ANSWER_ON_RINGS_OFFSET, 0, 12),
    boolField('masterCodeNeeded', 'General', 'Master Code needed', MASTER_CODE_NEEDED_OFFSET),
    boolField('shared', 'General', 'Shared phone line', SHARED_OFFSET),
    byteNumberField(
      'systemAttNum',
      'General',
      'System attendant number',
      SYSTEM_ATT_NUM_OFFSET,
      0,
      9,
      {
        allowBlank: true,
        decode: (byte) => {
          if (byte === 0) return '';
          return byte > 9 ? '7' : String(byte);
        },
        help: '0 or blank disables; values above 9 decode as 7.',
      },
    ),
    asciiField(
      'systemPhoneNum',
      'General',
      'System phone number',
      SYSTEM_PHONE_NUM_OFFSET,
      SYSTEM_PHONE_NUM_SIZE,
    ),
    boolField('intercomMode', 'General', 'Intercom mode', INTERCOM_MODE_OFFSET, { inverted: true }),
    {
      key: 'tcpSupport',
      group: 'General',
      name: 'TCP support',
      offset: TCP_SUPPORT_OFFSET,
      size: 1,
      kind: 'enum',
      editable: false,
      options: TCP_OPTIONS,
      help: 'Read-only board flag; direct network connections always use TCP.',
      decode: (buf) => (buf[TCP_SUPPORT_OFFSET] === 0 ? '0' : '1'),
    },
    asciiField('password', 'General', 'Board password', PASSWORD_OFFSET, PASSWORD_SIZE, {
      secret: true,
    }),
    byteNumberField('activeFc', 'General', 'Active flash code', ACTIVE_FC_OFFSET, 0, 255),
    byteNumberField(
      'strikeTimeTries',
      'General',
      'Strike time tries',
      STRIKE_TIME_TRIES_OFFSET,
      0,
      9,
      {
        allowBlank: true,
        decode: (byte) => (byte > 9 ? '9' : String(byte)),
        help: '0 disables; values above 9 clamp to 9.',
      },
    ),
    boolField('slaveMode', 'General', 'Slave mode', SLAVE_MODE_OFFSET, { inverted: true }),
    byteNumberField(
      'strikeTimeMin',
      'General',
      'Strike time minutes',
      STRIKE_TIME_MIN_OFFSET,
      0,
      9,
      {
        allowBlank: true,
        decode: (byte) => (byte > 9 ? '9' : String(byte)),
        help: '0 disables; values above 9 clamp to 9.',
      },
    ),
    {
      key: 'callerIdNumber',
      group: 'General',
      name: 'Caller ID number',
      offset: CALLER_ID_NUMBER_OFFSET,
      size: CALLER_ID_NUMBER_SIZE,
      kind: 'text',
      editable: true,
      maxLength: CALLER_ID_NUMBER_SIZE,
      decode: (buf) => readAscii1812(buf, CALLER_ID_NUMBER_OFFSET, CALLER_ID_NUMBER_SIZE),
      encode: (buf, value) => {
        const trimmed = value.trim();
        if (trimmed && !/^\d+$/.test(trimmed))
          throw httpError('Caller ID number must be digits only.', 400);
        if (trimmed.length > CALLER_ID_NUMBER_SIZE) {
          throw httpError(`Caller ID number cannot exceed ${CALLER_ID_NUMBER_SIZE} digits.`, 400);
        }
        writeAscii1812(buf, CALLER_ID_NUMBER_OFFSET, CALLER_ID_NUMBER_SIZE, trimmed);
      },
    },
    asciiField(
      'callerIdText',
      'General',
      'Caller ID text',
      CALLER_ID_TEXT_OFFSET,
      CALLER_ID_TEXT_SIZE,
    ),
    boolField('callerIdEnabled', 'General', 'Caller ID enabled', CALLER_ID_ENABLED_OFFSET),
    asciiField('accountName', 'General', 'Account name', ACCOUNT_NAME_OFFSET, ACCOUNT_NAME_SIZE),
    boolField('rebootRequired', 'General', 'Reboot required', REBOOT_REQUIRED_OFFSET, {
      editable: false,
    }),

    // 2. Relays
    byteNumberField(
      'expansionRelayCount',
      'Relays',
      'Expansion relay count',
      EXPANSION_RELAY_COUNT_OFFSET,
      0,
      6,
      {
        decode: (byte) => String(byte <= 6 ? byte : 6),
      },
    ),
  ];

  for (let i = 0; i < RELAY_COUNT; i++) {
    const base = RELAYS_OFFSET + i * RELAY_STRIDE;
    fields.push(
      asciiField(`relay${i}Name`, 'Relays', `Relay ${i} name`, base, RELAY_NAME_SIZE),
      byteNumberField(
        `relay${i}StrikeTime`,
        'Relays',
        `Relay ${i} strike time (s)`,
        base + RELAY_TIME_OFF,
        0,
        99,
        {
          decode: (byte) => String(Math.min(99, byte)),
        },
      ),
    );
    for (const tone of TONE_FIELDS) {
      fields.push({
        key: `relay${i}${tone.suffix}`,
        group: 'Relays',
        name: `Relay ${i} ${tone.label}`,
        offset: base + tone.off,
        size: 1,
        kind: 'enum',
        editable: true,
        options: TONE_OPTIONS,
        decode: (buf) => decodeTone1812(buf[base + tone.off] ?? 0),
        encode: (buf, value) => {
          buf[base + tone.off] = encodeTone1812(value, `Relay ${i} ${tone.label}`);
        },
      });
    }
  }

  // 3. Time Zones 1..4
  for (let i = 0; i < TIME_ZONE_COUNT; i++) {
    fields.push(
      ...scheduleGroupFields(
        `timeZone${i + 1}`,
        'Time Zones',
        `Time Zone ${i + 1}`,
        TIME_ZONES_OFFSET + i * TIME_ZONE_STRIDE,
      ),
    );
  }

  // 4. Hold Open 1..4
  for (let i = 0; i < HOLD_OPEN_COUNT; i++) {
    fields.push(
      ...scheduleGroupFields(
        `holdOpen${i + 1}`,
        'Hold Open',
        `Hold Open ${i + 1}`,
        HOLD_OPEN_OFFSET + i * HOLD_OPEN_STRIDE,
      ),
    );
  }

  // 5. Call Forward
  fields.push(
    {
      key: 'callForwardMode',
      group: 'Call Forward',
      name: 'Call forward mode',
      offset: CALL_FORWARD_OFFSET,
      size: 1,
      kind: 'enum',
      editable: true,
      options: CALL_FORWARD_OPTIONS,
      help: 'Off, always forward calls, or forward only during the scheduled times below.',
      decode: (buf) => {
        const raw = buf[CALL_FORWARD_OFFSET] ?? 0;
        return raw <= 2 ? String(raw) : '0';
      },
      encode: (buf, value) => {
        const trimmed = value.trim();
        if (!/^[012]$/.test(trimmed)) throw httpError('Call forward mode must be 0, 1, or 2.', 400);
        buf[CALL_FORWARD_OFFSET] = Number(trimmed);
      },
    },
    asciiField(
      'callForwardName',
      'Call Forward',
      'Call forward name',
      CALL_FORWARD_NAME_OFFSET,
      CALL_FORWARD_NAME_SIZE,
    ),
    asciiField(
      'callForwardNumber',
      'Call Forward',
      'Call forward number',
      CALL_FORWARD_NUMBER_OFFSET,
      CALL_FORWARD_NUMBER_SIZE,
    ),
    {
      key: 'callForwardTime',
      group: 'Call Forward',
      name: 'Call forward time',
      offset: CALL_FORWARD_BEGIN_OFFSET,
      size: 4,
      kind: 'timeRange',
      editable: true,
      decode: (buf) => readTimeRange1812(buf, CALL_FORWARD_BEGIN_OFFSET, CALL_FORWARD_END_OFFSET),
      encode: (buf, value) =>
        writeTimeRange1812(buf, CALL_FORWARD_BEGIN_OFFSET, CALL_FORWARD_END_OFFSET, value),
    },
    ...daysAndHolidayFields(
      'callForward',
      'Call Forward',
      'Call forward',
      CALL_FORWARD_DAYS_OFFSET,
      (buf) => buf[CALL_FORWARD_OFFSET] === 0xff && isBlankRange(buf, CALL_FORWARD_BEGIN_OFFSET, 4),
    ),
  );

  // 6. Do Not Disturb
  fields.push(
    boolField('dndEnabled', 'Do Not Disturb', 'Do Not Disturb enabled', DND_OFFSET),
    {
      key: 'dndTime',
      group: 'Do Not Disturb',
      name: 'Do Not Disturb time',
      offset: DND_BEGIN_OFFSET,
      size: 4,
      kind: 'timeRange',
      editable: true,
      decode: (buf) => readTimeRange1812(buf, DND_BEGIN_OFFSET, DND_END_OFFSET),
      encode: (buf, value) => writeTimeRange1812(buf, DND_BEGIN_OFFSET, DND_END_OFFSET, value),
    },
    ...daysAndHolidayFields(
      'dnd',
      'Do Not Disturb',
      'Do Not Disturb',
      DND_DAYS_OFFSET,
      (buf) => buf[DND_OFFSET] === 0xff && isBlankRange(buf, DND_BEGIN_OFFSET, 4),
    ),
  );

  // 7. Holidays 1..30
  for (let i = 0; i < HOLIDAY_COUNT; i++) {
    const base = HOLIDAYS_OFFSET + i * HOLIDAY_STRIDE;
    fields.push(
      asciiField(
        `holiday${i + 1}Name`,
        'Holidays',
        `Holiday ${i + 1} name`,
        base,
        HOLIDAY_NAME_SIZE,
      ),
      {
        key: `holiday${i + 1}Date`,
        group: 'Holidays',
        name: `Holiday ${i + 1} date`,
        offset: base + HOLIDAY_MONTH_OFF,
        size: 2,
        kind: 'date',
        editable: true,
        decode: (buf) => decodeDate1812(buf, base + HOLIDAY_MONTH_OFF),
        encode: (buf, value) =>
          writeDate1812(buf, base + HOLIDAY_MONTH_OFF, value, `Holiday ${i + 1} date`),
      },
      {
        key: `holiday${i + 1}Year`,
        group: 'Holidays',
        name: `Holiday ${i + 1} year`,
        offset: base + HOLIDAY_YEAR_OFF,
        size: 1,
        kind: 'number',
        editable: true,
        min: 0,
        max: 99,
        decode: (buf) => {
          const year = buf[base + HOLIDAY_YEAR_OFF];
          return year === undefined || year === DATA1812_FILL_BYTE ? '' : pad2(year);
        },
        encode: (buf, value) => {
          const parsed = parseOptionalIntInRange(value, 0, 99, `Holiday ${i + 1} year`);
          buf[base + HOLIDAY_YEAR_OFF] = parsed === null ? DATA1812_FILL_BYTE : parsed;
        },
      },
    );
  }

  // 8. Facility Codes 1..10
  for (let i = 0; i < FACILITY_CODE_COUNT; i++) {
    const offset = FACILITY_CODE_OFFSET + i * 2;
    fields.push({
      key: `facilityCode${i + 1}`,
      group: 'Facility Codes',
      name: `Facility code ${i + 1}`,
      offset,
      size: 2,
      kind: 'number',
      editable: true,
      min: 0,
      max: EMPTY_UINT16_1812 - 1,
      decode: (buf) => {
        const raw = buf.readUInt16LE(offset);
        return raw === EMPTY_UINT16_1812 ? '' : String(raw);
      },
      encode: (buf, value) => {
        const parsed = parseOptionalIntInRange(
          value,
          0,
          EMPTY_UINT16_1812 - 1,
          `Facility code ${i + 1}`,
        );
        buf.writeUInt16LE(parsed === null ? EMPTY_UINT16_1812 : parsed, offset);
      },
    });
  }

  // 9. Flash Codes 1..10
  for (let i = 0; i < FLASH_CODE_COUNT; i++) {
    const base = FLASH_CODES_OFFSET + i * FLASH_CODE_STRIDE;
    fields.push(
      asciiField(
        `flashCode${i + 1}Name`,
        'Flash Codes',
        `Flash code ${i + 1} name`,
        base,
        FLASH_CODE_NAME_SIZE,
      ),
      {
        key: `flashCode${i + 1}BeginDate`,
        group: 'Flash Codes',
        name: `Flash code ${i + 1} begin date`,
        offset: base + FLASH_CODE_BEGIN_MONTH_OFF,
        size: 2,
        kind: 'date',
        editable: true,
        decode: (buf) => decodeDate1812(buf, base + FLASH_CODE_BEGIN_MONTH_OFF),
        encode: (buf, value) =>
          writeDate1812(
            buf,
            base + FLASH_CODE_BEGIN_MONTH_OFF,
            value,
            `Flash code ${i + 1} begin date`,
          ),
      },
      {
        key: `flashCode${i + 1}EndDate`,
        group: 'Flash Codes',
        name: `Flash code ${i + 1} end date`,
        offset: base + FLASH_CODE_END_MONTH_OFF,
        size: 2,
        kind: 'date',
        editable: true,
        decode: (buf) => decodeDate1812(buf, base + FLASH_CODE_END_MONTH_OFF),
        encode: (buf, value) =>
          writeDate1812(
            buf,
            base + FLASH_CODE_END_MONTH_OFF,
            value,
            `Flash code ${i + 1} end date`,
          ),
      },
      {
        key: `flashCode${i + 1}Device`,
        group: 'Flash Codes',
        name: `Flash code ${i + 1} device`,
        offset: base + FLASH_CODE_DEV_TYPE_OFF,
        size: 4,
        kind: 'device',
        editable: true,
        decode: (buf) => decodeDevice1812(buf, base + FLASH_CODE_DEV_TYPE_OFF),
        encode: (buf, value) =>
          writeDevice1812(buf, base + FLASH_CODE_DEV_TYPE_OFF, value, `Flash code ${i + 1} device`),
      },
      {
        key: `flashCode${i + 1}RelayMode`,
        group: 'Flash Codes',
        name: `Flash code ${i + 1} relay mode`,
        offset: base + FLASH_CODE_TZ_MORH_OFF,
        size: 1,
        kind: 'enum',
        editable: true,
        options: RELAY_MODE_OPTIONS,
        decode: (buf) => decodeTzMorh1812(buf[base + FLASH_CODE_TZ_MORH_OFF] ?? 0xff).relayMode,
        encode: (buf, value) => {
          const trimmed = value.trim();
          if (trimmed !== 'momentary' && trimmed !== 'hold') {
            throw httpError(`Flash code ${i + 1} relay mode must be momentary or hold.`, 400);
          }
          const prev = buf[base + FLASH_CODE_TZ_MORH_OFF] ?? DATA1812_FILL_BYTE;
          const tzBits = prev === DATA1812_FILL_BYTE ? 0 : prev & 0x7f;
          buf[base + FLASH_CODE_TZ_MORH_OFF] = tzBits | (trimmed === 'hold' ? 0x80 : 0);
        },
      },
      {
        key: `flashCode${i + 1}TimeZones`,
        group: 'Flash Codes',
        name: `Flash code ${i + 1} time zones`,
        offset: base + FLASH_CODE_TZ_MORH_OFF,
        size: 1,
        kind: 'text',
        editable: true,
        maxLength: 13,
        decode: (buf) =>
          decodeTzMorh1812(buf[base + FLASH_CODE_TZ_MORH_OFF] ?? 0xff).timeZones.join(','),
        encode: (buf, value) => {
          const trimmed = value.trim();
          const tzs = trimmed
            ? trimmed
                .split(',')
                .map((part) => parseIntInRange(part, 0, 6, `Flash code ${i + 1} time zones`))
            : [];
          const prev = buf[base + FLASH_CODE_TZ_MORH_OFF] ?? DATA1812_FILL_BYTE;
          const mode = prev !== DATA1812_FILL_BYTE && (prev & 0x80) !== 0 ? 'hold' : 'momentary';
          buf[base + FLASH_CODE_TZ_MORH_OFF] = encodeTzMorh1812(tzs, mode);
        },
      },
    );
  }
  // 10. Board Email
  fields.push(
    asciiField('emailName', 'Board Email', 'Email sender name', EMAIL_NAME_OFFSET, EMAIL_TEXT_SIZE),
    asciiField(
      'emailOtherInfo',
      'Board Email',
      'Email other info',
      EMAIL_OTHER_OFFSET,
      EMAIL_TEXT_SIZE,
    ),
    asciiField(
      'emailAddress',
      'Board Email',
      'Email address',
      EMAIL_ADDRESS_OFFSET,
      EMAIL_TEXT_SIZE,
    ),
    asciiField('emailSmtp', 'Board Email', 'SMTP server', EMAIL_SMTP_OFFSET, EMAIL_TEXT_SIZE, {
      minFwRev: 12,
      help: 'Firmware revision 12 or newer is required for 192.168.* cellular email addresses.',
    }),
    {
      key: 'emailDns1',
      group: 'Board Email',
      name: 'Primary DNS server',
      offset: EMAIL_DNS1_OFFSET,
      size: 4,
      kind: 'text',
      editable: true,
      maxLength: 15,
      decode: (buf) => readIpv41812(buf, EMAIL_DNS1_OFFSET),
      encode: (buf, value) => writeIpv41812(buf, EMAIL_DNS1_OFFSET, value),
    },
    {
      key: 'emailSmtpPort',
      group: 'Board Email',
      name: 'SMTP port',
      offset: EMAIL_SMTP_PORT_OFFSET,
      size: 2,
      kind: 'number',
      editable: true,
      min: 1,
      max: 65535,
      minFwRev: 6,
      help: 'Firmware revision 5 and older support SMTP port 25 only.',
      decode: (buf) => {
        const port = buf.readUInt16LE(EMAIL_SMTP_PORT_OFFSET);
        return port === EMPTY_UINT16_1812 ? '25' : String(port);
      },
      encode: (buf, value) => {
        const port = parseIntInRange(value, 1, 65535, 'SMTP port');
        buf.writeUInt16LE(port, EMAIL_SMTP_PORT_OFFSET);
      },
    },
    {
      key: 'emailGmtOffset',
      group: 'Board Email',
      name: 'GMT offset',
      offset: GMT_OFFSET_OFFSET,
      size: 1,
      kind: 'number',
      editable: true,
      min: -12,
      max: 14,
      decode: (buf) => {
        const raw = buf[GMT_OFFSET_OFFSET] ?? 0;
        return String(raw > 0x7f ? raw - 0x100 : raw);
      },
      encode: (buf, value) => {
        const offset = parseOptionalIntInRange(value, -12, 14, 'GMT offset');
        buf[GMT_OFFSET_OFFSET] = (offset ?? 0) & 0xff;
      },
    },
    boolField('emailAuthEnabled', 'Board Email', 'SMTP authentication enabled', EMAIL_AUTH_OFFSET),
    asciiField('dslUserId', 'Board Email', 'DSL user ID', DSL_USER_ID_OFFSET, DSL_USER_ID_SIZE),
    {
      key: 'dslPassword',
      group: 'Board Email',
      name: 'DSL password',
      offset: DSL_PASSWORD_OFFSET,
      size: DSL_PASSWORD_SIZE,
      kind: 'text',
      editable: true,
      secret: true,
      maxLength: DSL_PASSWORD_SIZE,
      decode: (buf) =>
        decodeCellPass1812(readAscii1812(buf, DSL_PASSWORD_OFFSET, DSL_PASSWORD_SIZE)),
      encode: (buf, value) => {
        const mapped = encodeCellPass1812(value);
        if (mapped.length > DSL_PASSWORD_SIZE) {
          throw httpError(`DSL password cannot exceed ${DSL_PASSWORD_SIZE} characters.`, 400);
        }
        writeAscii1812(buf, DSL_PASSWORD_OFFSET, DSL_PASSWORD_SIZE, mapped);
      },
    },
    {
      key: 'emailDisabled',
      group: 'Board Email',
      name: 'Board email',
      offset: EMAIL_DSBL_OFFSET,
      size: 1,
      kind: 'enum',
      editable: true,
      options: EMAIL_DSBL_OPTIONS,
      help: 'Whether the board sends email notifications.',
      decode: (buf) => (buf[EMAIL_DSBL_OFFSET] === 0 ? '0' : '1'),
      encode: (buf, value) => {
        const trimmed = value.trim();
        if (trimmed !== '0' && trimmed !== '1') throw httpError('Board email must be 0 or 1.', 400);
        buf[EMAIL_DSBL_OFFSET] = Number(trimmed);
      },
    },
  );

  // 11. Email Notifications (53 tx toggles mapping 1:1 to EVENT_TABLE_1812 0x00..0x34 + 20 device filters)
  // Verified in DKS1812.exe.txt: .text:0049a109..0049a19d and .text:004a3844..004a3903 loop i = 0..0x34 at +0x23b.
  for (let i = 0; i < TX_NOTIFY_COUNT; i++) {
    const def = EVENT_TABLE_1812[i];
    if (!def) continue;
    const label = [def.eventType.trim(), def.name.trim(), def.access.trim()]
      .filter(Boolean)
      .join(' — ');
    fields.push(
      boolField(
        `notifyTx${i.toString(16).padStart(2, '0')}`,
        'Email Notifications',
        label,
        TX_NOTIFY_OFFSET + i,
      ),
    );
  }
  for (let i = 0; i < DEV_NOTIFY_COUNT; i++) {
    const offset = DEV_NOTIFY_OFFSET + i * DEV_NOTIFY_STRIDE;
    fields.push({
      key: `devNotify${i + 1}`,
      group: 'Email Notifications',
      name: `Device filter ${i + 1}`,
      offset,
      size: DEV_NOTIFY_STRIDE,
      kind: 'device',
      editable: true,
      decode: (buf) => decodeDevice1812(buf, offset),
      encode: (buf, value) => writeDevice1812(buf, offset, value, `Device filter ${i + 1}`),
    });
  }

  // 12. Troubleshooting (read-only opcode-0x19 tail)
  fields.push(
    {
      key: 'tsIpAddress',
      group: 'Troubleshooting',
      name: 'IP address',
      offset: TROUBLESHOOTING_OFFSET,
      size: 4,
      kind: 'text',
      editable: false,
      decode: (buf) => decodeTroubleshooting1812(buf).ipAddress,
    },
    {
      key: 'tsGatewayAddress',
      group: 'Troubleshooting',
      name: 'Gateway address',
      offset: TROUBLESHOOTING_OFFSET + 4,
      size: 4,
      kind: 'text',
      editable: false,
      decode: (buf) => decodeTroubleshooting1812(buf).gatewayAddress,
    },
    {
      key: 'tsMask',
      group: 'Troubleshooting',
      name: 'Subnet mask',
      offset: TROUBLESHOOTING_OFFSET + 8,
      size: 4,
      kind: 'text',
      editable: false,
      decode: (buf) => decodeTroubleshooting1812(buf).mask,
    },
    {
      key: 'tsPortNumber',
      group: 'Troubleshooting',
      name: 'Port number',
      offset: TROUBLESHOOTING_OFFSET + 12,
      size: 2,
      kind: 'number',
      editable: false,
      decode: (buf) => {
        const port = decodeTroubleshooting1812(buf).portNumber;
        return port === null ? '' : String(port);
      },
    },
    {
      key: 'tsMultipleSystem',
      group: 'Troubleshooting',
      name: 'Multiple system',
      offset: TROUBLESHOOTING_OFFSET + 14,
      size: 1,
      kind: 'bool',
      editable: false,
      decode: (buf) => boolText(decodeTroubleshooting1812(buf).multipleSystem),
    },
    {
      key: 'tsMacAddress',
      group: 'Troubleshooting',
      name: 'MAC address',
      offset: TROUBLESHOOTING_OFFSET + 15,
      size: 6,
      kind: 'text',
      editable: false,
      decode: (buf) => decodeTroubleshooting1812(buf).macAddress,
    },
  );

  return fields;
}

const FIELDS_1812 = buildFieldDefs();
const FIELD_BY_KEY_1812 = new Map(FIELDS_1812.map((field) => [field.key, field]));

function toGateSetting(
  field: SettingDef1812,
  value: string,
  boardInfo?: BoardInfo | null,
): GateSetting {
  const fwWarning =
    boardInfo && boardInfo.fwRev > 20 && field.key === 'accountName' ? FW20_WARNING : undefined;
  const help = fwWarning ? (field.help ? `${field.help} ${fwWarning}` : fwWarning) : field.help;
  return {
    key: field.key,
    group: field.group,
    name: field.name,
    offset: field.offset,
    size: field.size,
    value,
    editable: field.editable,
    secret: Boolean(field.secret),
    note: field.note ?? null,
    maxLength: field.maxLength ?? null,
    kind: field.kind,
    ...(field.min !== undefined && { min: field.min }),
    ...(field.max !== undefined && { max: field.max }),
    ...(field.options && { options: field.options }),
    ...(field.minFwRev !== undefined && { minFwRev: field.minFwRev }),
    ...(field.maxFwRev !== undefined && { maxFwRev: field.maxFwRev }),
    ...(help && { help }),
  };
}

// Emits the 1812 settings schema rows with Section 3.2 metadata (values blanked for metadata/schema inspection).
export function settingFields1812(boardInfo?: BoardInfo | null): GateSetting[] {
  return FIELDS_1812.map((field) => toGateSetting(field, '', boardInfo));
}

// Looks up group and display name metadata for a 1812 setting key (`gate_settings` persistence).
export function settingMetadataByKey1812(key: string): { grp: string; name: string } | undefined {
  const field = FIELD_BY_KEY_1812.get(key);
  if (!field) return undefined;
  return { grp: field.group, name: field.name };
}

// Decodes all 12 groups of 1812 settings from `data1812.bin`; secret values are masked with `•`.
export function decodeSettings1812(files: BoardFiles, boardInfo?: BoardInfo | null): GateSetting[] {
  const buf = data1812Buffer(files);
  return FIELDS_1812.map((field) => {
    const raw = field.decode(buf);
    const value = field.secret ? maskSecret(raw) : raw;
    return toGateSetting(field, value, boardInfo);
  });
}

// Decodes non-secret settings into a flat working-copy map (omits `masterCode`, `password`, and `dslPassword`).
export function decodeWorkingSettings1812(files: BoardFiles): Record<string, string> {
  const buf = data1812Buffer(files);
  const out: Record<string, string> = {};
  for (const field of FIELDS_1812) {
    if (field.secret) continue;
    out[field.key] = field.decode(buf);
  }
  return out;
}

// Derives structured firmware compatibility notices for Series 1812 panels based on `fwRev`.
export function boardNoticesFor1812(
  boardInfo: Pick<BoardInfo, 'fwRev'> | null | undefined,
): BoardNotice[] {
  if (!boardInfo || typeof boardInfo.fwRev !== 'number') return [];
  const { fwRev } = boardInfo;
  const notices: BoardNotice[] = [];
  if (fwRev <= 5) {
    notices.push({
      severity: 'warning',
      code: 'fw_smtp_port_25_only',
      message: `Firmware revision ${fwRev} requires SMTP port 25.`,
    });
  }
  if (fwRev < 12) {
    notices.push({
      severity: 'warning',
      code: 'fw_speaker_always_on',
      message: `Firmware revision ${fwRev} cannot turn off speaker during dialing (requires revision 12 or newer).`,
    });
    notices.push({
      severity: 'warning',
      code: 'fw_no_192_168_smtp',
      message: `Firmware revision ${fwRev} does not support 192.168.* cellular email addresses (requires revision 12 or newer).`,
    });
  }
  return notices;
}

function checkFirmwareGate(key: string, value: string, boardInfo?: BoardInfo | null): void {
  if (!boardInfo || typeof boardInfo.fwRev !== 'number') return;
  const { fwRev } = boardInfo;
  if (fwRev <= 5 && key === 'emailSmtpPort' && value.trim() !== '25') {
    throw httpError(`SMTP port must be 25 on firmware revision ${fwRev}.`, 400);
  }
  if (
    fwRev < 12 &&
    key === 'speakerDuringDialing' &&
    !parseBoolText(value, 'Speaker during dialing')
  ) {
    throw httpError(
      `Speaker during dialing cannot be turned off on firmware revision ${fwRev} (requires 12 or newer).`,
      400,
    );
  }
  if (fwRev < 12 && key === 'emailSmtp' && value.includes('192.168.')) {
    throw httpError(
      `Cellular email addresses using 192.168.* are not supported on firmware revision ${fwRev} (requires 12 or newer).`,
      400,
    );
  }
}

function checkUniqueRelayTones(buf: Buffer, changedKeys: Set<string>): void {
  const touchesToneOrCount =
    changedKeys.has('expansionRelayCount') ||
    [...changedKeys].some((key) => key.startsWith('relay') && key.includes('Tone'));
  if (!touchesToneOrCount) return;
  const rawExp = buf[EXPANSION_RELAY_COUNT_OFFSET] ?? 0;
  const expansion = rawExp <= 6 ? rawExp : 6;
  const activeCount = SERIES1812_BUILT_IN_RELAYS + expansion;
  const seen = new Map<string, string>();
  for (let i = 0; i < activeCount; i++) {
    const base = RELAYS_OFFSET + i * RELAY_STRIDE;
    for (const tone of TONE_FIELDS) {
      const val = decodeTone1812(buf[base + tone.off] ?? 0);
      if (!val) continue;
      const existing = seen.get(val);
      if (existing) {
        throw httpError(
          `Tone ${val} is already used by ${existing} and cannot also be assigned to Relay ${i} ${tone.label}.`,
          409,
        );
      }
      seen.set(val, `Relay ${i} ${tone.label}`);
    }
  }
}

// Validates relay-tone uniqueness across active 1812 relays when tone keys or expansionRelayCount actually changed.
export function validateRelayToneEdits1812(files: BoardFiles, changedKeys: Iterable<string>): void {
  checkUniqueRelayTones(data1812Buffer(files), new Set(changedKeys));
}

// Applies validated setting edits onto a cloned `data1812.bin`, enforcing firmware gates and relay tone uniqueness.
// Pass `{ skipValidation: true }` for internal rebuilds of pulled board images, or `{ skipToneCheck: true }` when
// the caller runs `validateToneEdits` separately after checking profile capabilities.
export function applySettings1812(
  files: BoardFiles,
  changes: Record<string, unknown> | null | undefined,
  boardInfo?: BoardInfo | null,
  opts?: { skipValidation?: boolean; skipToneCheck?: boolean },
): FamilyApplySettingsResult {
  const base = data1812Buffer(files);
  const out = Buffer.from(base);
  const changed: FamilyApplySettingsResult['changed'] = [];
  const changedKeys = new Set<string>();
  const skipValidation = opts?.skipValidation === true;

  for (const [key, raw] of Object.entries(changes ?? {})) {
    const field = FIELD_BY_KEY_1812.get(key);
    if (!field) throw httpError(`Unknown setting ${key}.`, 400);
    const value = scalarInputText1812(raw, field.name);
    if (field.secret && value.length > 0 && ALL_BULLETS_RE.test(value)) continue;
    if (!field.editable || !field.encode) throw httpError(`${field.name} is read-only.`, 400);
    if (!skipValidation && field.secret && value.trim().length === 0) {
      throw httpError(
        `${field.name} cannot be cleared to blank. Enter a new value or omit it to keep the current value.`,
        400,
      );
    }
    if (!skipValidation) checkFirmwareGate(key, value, boardInfo);
    const fromRaw = field.decode(out);
    const prevBytes = Buffer.from(out.subarray(field.offset, field.offset + field.size));
    field.encode(out, value);
    const toRaw = field.decode(out);
    if (fromRaw === toRaw) {
      if (!skipValidation) prevBytes.copy(out, field.offset);
      continue;
    }
    changedKeys.add(key);
    const from = field.secret ? maskSecret(fromRaw) : fromRaw;
    const to = field.secret ? maskSecret(toRaw) : toRaw;
    changed.push({ key, name: field.name, from, to });
  }

  if (!skipValidation && !opts?.skipToneCheck) checkUniqueRelayTones(out, changedKeys);

  const bytes: FamilyApplySettingsResult['bytes'] = [];
  for (let i = 0; i < out.length; i++) {
    const from = base[i];
    const to = out[i];
    if (from !== undefined && to !== undefined && from !== to) bytes.push({ offset: i, from, to });
  }
  return {
    files: { ...files, [DATA1812_FILE]: out },
    changed,
    bytes,
    map: blockMap1812(base, out),
  };
}
