/**
 * @module src/board-1812
 *
 * Byte-exact layout constants, binary primitives, coverage/gap preservation, and round-trip helpers for the
 * DoorKing 1812 Access Plus `data1812.bin` image (6,144 B = 96 × 64-B blocks, `0x0000..0x17FF`).
 * Offsets and encodings follow `api/docs/BITMAP-1812.md` and `plans/1812-support.md` §3.3.
 */
import {
  DATA1812_BLOCK_COUNT,
  DATA1812_BLOCK_SIZE,
  DATA1812_FILL_BYTE,
  DATA1812_SIZE,
  SERIES1812_BUILT_IN_RELAYS,
  SERIES1812_ENTRY_CODE_DIGITS,
  SERIES1812_MAX_RELAYS,
  TROUBLESHOOTING_OFFSET,
} from '@rouing/doorking-protocol/board-1812';
import { httpError } from './errors.ts';
import { pad2 } from './shared.ts';

export {
  DATA1812_BLOCK_COUNT,
  DATA1812_BLOCK_SIZE,
  DATA1812_FILE,
  DATA1812_FILL_BYTE,
  DATA1812_SIZE,
  SERIES1812_BUILT_IN_RELAYS,
  SERIES1812_ENTRY_CODE_DIGITS,
  SERIES1812_IMAGE_SIZE,
  SERIES1812_MAX_RELAYS,
  TROUBLESHOOTING_OFFSET,
  TROUBLESHOOTING_SIZE,
  VERIFY_IGNORE_1812,
} from '@rouing/doorking-protocol/board-1812';
export const EMPTY_UINT24_1812 = 0xffffff;
export const EMPTY_UINT16_1812 = 0xffff;

/** Magic password substitution applied at `0x17AF..0x17BE` by DKS1812.exe. */
export const CELL_PASS_PLAIN = 'CellPass';
export const CELL_PASS_BOARD = 'ZbnAe2319eCCks&B';

/** `data1812.bin` field offsets and record strides (`0x0000..0x17FF`). */
export const MASTER_CODE_OFFSET = 0x0000;
export const MASTER_CODE_SIZE = 2;
export const RAND_STAMP_OFFSET = 0x0002;
export const CONFIGURE_TBL_OFFSET = 0x0006;

export const DOUBLE_RING_OFFSET = 0x000b;
export const CALL_WAITING_OFFSET = 0x000c;
export const ALLOW_TT_OFFSET = 0x000d;
export const DIAL_AFTER_OFFSET = 0x000e;
export const PHONE_DARH_OFFSET = 0x000f;
export const PHONE_DARH_SIZE = 20;
export const TALK_TIME_OFFSET = 0x0023;
export const NUMBER_RINGS_OFFSET = 0x0024;
export const HANG_UP_OFFSET = 0x0025;
export const OVERRIDE_SEC_OFFSET = 0x0026;
export const ANSWER_IN_OFFSET = 0x0027;
export const ANSWER_ON_RINGS_OFFSET = 0x0028;
export const MASTER_CODE_NEEDED_OFFSET = 0x0029;
export const SHARED_OFFSET = 0x002a;
export const SYSTEM_ATT_NUM_OFFSET = 0x002b;
export const SYSTEM_PHONE_NUM_OFFSET = 0x002c;
export const SYSTEM_PHONE_NUM_SIZE = 20;
export const INTERCOM_MODE_OFFSET = 0x0040;
export const TCP_SUPPORT_OFFSET = 0x0041;
export const PASSWORD_OFFSET = 0x0042;
export const PASSWORD_SIZE = 6;
export const ACTIVE_FC_OFFSET = 0x0048;

export const RELAYS_OFFSET = 0x0110;
export const RELAY_COUNT = SERIES1812_MAX_RELAYS; // 2 built-in (`0x0110..0x0137`) + 6 expansion (`0x0138..0x01AF`)
export const RELAY_STRIDE = 20;
export const RELAY_NAME_SIZE = 15;
export const RELAY_TIME_OFF = 0x0f;
export const RELAY_MOMENTARY_OFF = 0x10;
export const RELAY_HOLD_OFF = 0x11;
export const RELAY_RELEASE_OFF = 0x12;
export const RELAY_HOLD_1HR_OFF = 0x13;
export const RELAY_TONE_NONE = 0x0c;

export const STRIKE_TIME_TRIES_OFFSET = 0x01b0;
export const SLAVE_MODE_OFFSET = 0x01b1;
export const STRIKE_TIME_MIN_OFFSET = 0x01b2;

export const EMAIL_NAME_OFFSET = 0x01b3;
export const EMAIL_OTHER_OFFSET = 0x01d3;
export const EMAIL_ADDRESS_OFFSET = 0x01f3;
export const EMAIL_SMTP_OFFSET = 0x0213;
export const EMAIL_TEXT_SIZE = 32;
export const EMAIL_DNS1_OFFSET = 0x0233;
export const EMAIL_SMTP_PORT_OFFSET = 0x0237;

export const TX_NOTIFY_OFFSET = 0x023b;
export const TX_NOTIFY_COUNT = 53;

export const DEV_NOTIFY_OFFSET = 0x02d1;
export const DEV_NOTIFY_COUNT = 20;
export const DEV_NOTIFY_STRIDE = 4;

export const HOLIDAYS_OFFSET = 0x0321;
export const HOLIDAY_COUNT = 30;
export const HOLIDAY_STRIDE = 18;
export const HOLIDAY_NAME_SIZE = 15;
export const HOLIDAY_MONTH_OFF = 0x0f;
export const HOLIDAY_YEAR_OFF = 0x11;

export const TIME_ZONES_OFFSET = 0x053d;
export const TIME_ZONE_COUNT = 4;
export const TIME_ZONE_STRIDE = 7;

export const CALL_FORWARD_OFFSET = 0x0559;
export const CALL_FORWARD_NAME_OFFSET = 0x055a;
export const CALL_FORWARD_NAME_SIZE = 15;
export const CALL_FORWARD_NUMBER_OFFSET = 0x0569;
export const CALL_FORWARD_NUMBER_SIZE = 20;
export const CALL_FORWARD_BEGIN_OFFSET = 0x057d;
export const CALL_FORWARD_END_OFFSET = 0x057f;
export const CALL_FORWARD_DAYS_OFFSET = 0x0581;

export const DND_OFFSET = 0x0582;
export const DND_BEGIN_OFFSET = 0x0583;
export const DND_END_OFFSET = 0x0585;
export const DND_DAYS_OFFSET = 0x0587;

export const HOLD_OPEN_OFFSET = 0x0588;
export const HOLD_OPEN_COUNT = 4;
export const HOLD_OPEN_STRIDE = 7;

export const FACILITY_CODE_OFFSET = 0x05a4;
export const FACILITY_CODE_COUNT = 10;

export const FLASH_CODES_OFFSET = 0x05b8;
export const FLASH_CODE_COUNT = 10;
export const FLASH_CODE_STRIDE = 24;
export const FLASH_CODE_NAME_SIZE = 15;
export const FLASH_CODE_BEGIN_MONTH_OFF = 0x0f;
export const FLASH_CODE_END_MONTH_OFF = 0x11;
export const FLASH_CODE_DEV_TYPE_OFF = 0x13;
export const FLASH_CODE_TZ_MORH_OFF = 0x17;

export const CALLER_ID_NUMBER_OFFSET = 0x06a8;
export const CALLER_ID_NUMBER_SIZE = 10;
export const CALLER_ID_TEXT_OFFSET = 0x06b2;
export const CALLER_ID_TEXT_SIZE = 15;

export const RESIDENTS_OFFSET = 0x06c1;
export const RESIDENT_STRIDE = 0x2b; // 43 bytes
export const RESIDENT_SLOT_COUNT = 100;
export const RESIDENT_DIR_SLOTS = 50; // 0..49 (`0x06C1..0x0F26`); device-only 50..99 (`0x0F27..0x178C`)
export const RESIDENT_NAME_OFF = 0x00;
export const RESIDENT_NAME_SIZE = 15;
export const RESIDENT_DIR_CODE_OFF = 0x0f;
export const RESIDENT_PHONE_OFF = 0x10;
export const RESIDENT_PHONE_SIZE = 20;
export const RESIDENT_DEV_TYPE_OFF = 0x24;
export const RESIDENT_DEVICE_OFF = 0x25;
export const RESIDENT_TZ_MORH_OFF = 0x28;
export const RESIDENT_PAD_OFF = 0x29;

export const GMT_OFFSET_OFFSET = 0x178d;
export const EMAIL_AUTH_OFFSET = 0x178e;
export const DSL_USER_ID_OFFSET = 0x178f;
export const DSL_USER_ID_SIZE = 32;
export const DSL_PASSWORD_OFFSET = 0x17af;
export const DSL_PASSWORD_SIZE = 16;
export const EMAIL_DSBL_OFFSET = 0x17bf;
export const REBOOT_REQUIRED_OFFSET = 0x17c0;
export const CALLER_ID_ENABLED_OFFSET = 0x17c1;
export const EXPANSION_RELAY_COUNT_OFFSET = 0x17c2;
export const ACCOUNT_NAME_OFFSET = 0x17c3;
export const ACCOUNT_NAME_SIZE = 15;

export type DevType1812 = 'card' | 'transmitter' | 'access_code' | 'other';
export type RelayMode1812 = 'momentary' | 'hold';

export interface Troubleshooting1812 {
  ipAddress: string;
  gatewayAddress: string;
  mask: string;
  portNumber: number | null;
  multipleSystem: boolean;
  macAddress: string;
}

export interface RelayState1812 {
  relay: number;
  code: string;
  state: string;
  name: string;
}

export interface TalkTime1812 {
  minutes: number;
  seconds: number;
  totalSeconds: number;
  text: string;
}

export interface DiffResult1812 {
  ok: boolean;
  bytes: number;
  offsets: string[];
}

const DAY_LETTERS = 'SMTWTFS';
const DEV_TYPE_TO_BYTE: Record<DevType1812, number> = {
  card: 0,
  transmitter: 1,
  access_code: 2,
  other: 3,
};
const BYTE_TO_DEV_TYPE: readonly (DevType1812 | '')[] = [
  'card',
  'transmitter',
  'access_code',
  'other',
];
const SCRAMBLE_BYTE = 0xaa;
const MAX_REPORTED_OFFSETS = 10;
const MAX_DEVICE_CARD_TX = 65_535;
const MAX_DEVICE_CODE_OTHER = 0xfffffe; // 16,777,214

const hexOffset = (offset: number): string => offset.toString(16).padStart(4, '0');

// Returns true when every byte in `buf[start..end)` equals `target`.
export function allBytesEqual(buf: Buffer, start: number, end: number, target: number): boolean {
  for (let i = start; i < end; i++) {
    if (buf[i] !== target) return false;
  }
  return true;
}

// Type guard checking own keys of `DEV_TYPE_TO_BYTE` (blocks prototype properties like `constructor`/`toString`).
export function isDevType1812(value: string): value is DevType1812 {
  return Object.hasOwn(DEV_TYPE_TO_BYTE, value);
}

// Converts an `unknown` scalar input (`string`/`number`/`bigint`/nullish) to text; rejects objects/arrays/booleans with HTTP 400.
export function scalarInputText1812(raw: unknown, label = 'Value'): string {
  if (raw === null || raw === undefined) return '';
  if (typeof raw === 'string') return raw;
  if (typeof raw === 'number' || typeof raw === 'bigint') return String(raw);
  throw httpError(`${label} must be text or a number.`, 400);
}

// Throws when `buf` is not an exact 6,144-byte `data1812.bin` buffer.
export function assertData1812(buf: Buffer | undefined): asserts buf is Buffer {
  if (!Buffer.isBuffer(buf) || buf.length !== DATA1812_SIZE) {
    throw httpError(
      `data1812.bin must be ${DATA1812_SIZE} bytes (got ${buf?.length ?? 'none'}).`,
      400,
    );
  }
}

// Allocates a blank `0xFF`-initialized 6,144-byte `data1812.bin` image.
export function blankData1812(): Buffer {
  return Buffer.alloc(DATA1812_SIZE, DATA1812_FILL_BYTE);
}

// Returns the byte offset of resident slot `0..99` inside `data1812.bin`.
export function slotOffset1812(slot: number): number {
  if (!Number.isInteger(slot) || slot < 0 || slot >= RESIDENT_SLOT_COUNT) {
    throw httpError(`1812 resident slot must be 0..${RESIDENT_SLOT_COUNT - 1} (got ${slot}).`, 400);
  }
  return RESIDENTS_OFFSET + slot * RESIDENT_STRIDE;
}

// Reads a NUL-padded ASCII string (`FUN_0049bfb0`); returns `''` when all `0xFF` or starting with `0x00`.
export function readAscii1812(buf: Buffer, offset: number, length: number): string {
  const end = Math.min(offset + length, buf.length);
  if (allBytesEqual(buf, offset, end, DATA1812_FILL_BYTE)) return '';
  let stop = end;
  for (let i = offset; i < end; i++) {
    if (buf[i] === 0x00) {
      stop = i;
      break;
    }
  }
  if (stop === offset || allBytesEqual(buf, offset, stop, DATA1812_FILL_BYTE)) return '';
  return buf.toString('latin1', offset, stop);
}

// Writes a NUL-padded ASCII string (`FUN_0049bfb0`), truncated to `length` bytes. Optional `fill` defaults to `0x00`.
export function writeAscii1812(
  buf: Buffer,
  offset: number,
  length: number,
  value: string,
  fill = 0x00,
): void {
  buf.fill(fill, offset, offset + length);
  if (!value) return;
  const encoded = Buffer.from(value, 'latin1');
  encoded.copy(buf, offset, 0, Math.min(encoded.length, length));
}

// Reads a 4-byte IPv4 address (`FUN_0049c0f0`); returns `''` when all `0xFF`.
export function readIpv41812(buf: Buffer, offset: number): string {
  if (allBytesEqual(buf, offset, offset + 4, DATA1812_FILL_BYTE)) return '';
  return `${buf[offset]}.${buf[offset + 1]}.${buf[offset + 2]}.${buf[offset + 3]}`;
}

// Writes a 4-byte IPv4 address (`FUN_0049c0f0`); blank writes `0xFF 0xFF 0xFF 0xFF`.
export function writeIpv41812(buf: Buffer, offset: number, value: string): void {
  const trimmed = value.trim();
  if (!trimmed) {
    buf.fill(DATA1812_FILL_BYTE, offset, offset + 4);
    return;
  }
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(trimmed);
  if (!match) throw httpError(`Invalid IPv4 address "${trimmed}".`, 400);
  const octets = match.slice(1, 5).map(Number);
  if (octets.some((octet) => octet < 0 || octet > 255)) {
    throw httpError(`Invalid IPv4 address "${trimmed}".`, 400);
  }
  for (let i = 0; i < 4; i++) buf[offset + i] = octets[i] ?? 0;
}

// Reads a 2-byte `[min, hr24]` time (`FUN_0049c3b0`); returns `''` for `[0xFF, 0xFF]` or out-of-range values.
export function readTime1812(buf: Buffer, offset: number): string {
  const minute = buf[offset];
  const hour = buf[offset + 1];
  if (minute === undefined || hour === undefined || minute === 0xff || hour === 0xff) return '';
  if (minute > 59 || hour > 23) return '';
  return `${pad2(hour)}:${pad2(minute)}`;
}

// Writes a 2-byte `[min, hr24]` time (`FUN_0049c3b0`); blank writes `[0xFF, 0xFF]`.
export function writeTime1812(buf: Buffer, offset: number, value: string): void {
  const trimmed = value.trim();
  if (!trimmed) {
    buf[offset] = 0xff;
    buf[offset + 1] = 0xff;
    return;
  }
  const match = /^(\d{2}):(\d{2})$/.exec(trimmed);
  if (!match) throw httpError(`Invalid 24-hour time "${trimmed}" (expected HH:MM).`, 400);
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour > 23 || minute > 59)
    throw httpError(`Invalid 24-hour time "${trimmed}" (expected 00:00..23:59).`, 400);
  buf[offset] = minute;
  buf[offset + 1] = hour;
}

// Reads a `HH:MM-HH:MM` pair from two `[min, hr24]` offsets; returns `''` if either side is unset.
export function readTimeRange1812(buf: Buffer, beginOffset: number, endOffset: number): string {
  const begin = readTime1812(buf, beginOffset);
  const end = readTime1812(buf, endOffset);
  if (!begin || !end) return '';
  return `${begin}-${end}`;
}

// Writes a `HH:MM-HH:MM` pair to two `[min, hr24]` offsets; blank clears both to `[0xFF, 0xFF]`.
export function writeTimeRange1812(
  buf: Buffer,
  beginOffset: number,
  endOffset: number,
  value: string,
): void {
  const trimmed = value.trim();
  if (!trimmed) {
    writeTime1812(buf, beginOffset, '');
    writeTime1812(buf, endOffset, '');
    return;
  }
  const parts = trimmed.split('-');
  const [begin, end] = parts;
  if (parts.length !== 2 || begin === undefined || end === undefined)
    throw httpError(`Invalid time range "${trimmed}" (expected HH:MM-HH:MM).`, 400);
  writeTime1812(buf, beginOffset, begin);
  writeTime1812(buf, endOffset, end);
}

// Decodes a 1812 `DevType` byte (`0..3`), returning `''` for `0xFF` or unknown values.
export function decodeDevType1812(byte: number): DevType1812 | '' {
  if (byte < 0 || byte >= BYTE_TO_DEV_TYPE.length) return '';
  return BYTE_TO_DEV_TYPE[byte] ?? '';
}

// Encodes a 1812 `DevType` string (`''` -> `0xFF`), rejecting unknown or prototype-inherited keys.
export function encodeDevType1812(devType: DevType1812 | ''): number {
  if (!devType) return 0xff;
  if (!isDevType1812(devType))
    throw httpError(`Unknown 1812 device type "${String(devType)}".`, 400);
  return DEV_TYPE_TO_BYTE[devType];
}

// Reads an unsigned 24-bit LE integer, returning `null` for the empty sentinel `0xFFFFFF`.
export function readUint24LE(buf: Buffer, offset: number): number | null {
  const value = (buf[offset] ?? 0) | ((buf[offset + 1] ?? 0) << 8) | ((buf[offset + 2] ?? 0) << 16);
  return value === EMPTY_UINT24_1812 ? null : value;
}

// Writes an unsigned 24-bit LE integer (`null` writes `0xFFFFFF`).
export function writeUint24LE(buf: Buffer, offset: number, value: number | null): void {
  if (value === null) {
    buf[offset] = 0xff;
    buf[offset + 1] = 0xff;
    buf[offset + 2] = 0xff;
    return;
  }
  if (!Number.isInteger(value) || value < 0 || value >= EMPTY_UINT24_1812) {
    throw httpError(`1812 uint24 value must be 0..${EMPTY_UINT24_1812 - 1} (got ${value}).`, 400);
  }
  buf[offset] = value & 0xff;
  buf[offset + 1] = (value >> 8) & 0xff;
  buf[offset + 2] = (value >> 16) & 0xff;
}

// Formats a decoded 1812 device number (`access_code`/`other` zero-padded to min 5 digits per `FUN_004a8e30`).
export function formatDeviceNumber1812(devType: DevType1812 | '', value: number | null): string {
  if (!devType || value === null) return '';
  if (devType === 'access_code' || devType === 'other')
    return String(value).padStart(SERIES1812_ENTRY_CODE_DIGITS, '0');
  return String(value);
}

// Parses and validates a 1812 device number string against its `DevType` range.
export function parseDeviceNumber1812(devType: DevType1812, raw: string): number {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed))
    throw httpError(`Device number "${trimmed}" must be digits only.`, 400);
  const value = Number(trimmed);
  const max =
    devType === 'card' || devType === 'transmitter' ? MAX_DEVICE_CARD_TX : MAX_DEVICE_CODE_OTHER;
  if (!Number.isSafeInteger(value) || value < 0 || value > max) {
    throw httpError(`Device number for ${devType} must be 0..${max} (got ${trimmed}).`, 400);
  }
  return value;
}

// Decodes MSB-first Day+Hol byte (`0x80`=Sun .. `0x02`=Sat, `0x01`=Hol) into a 7-char `SMTWTFS` mask and holiday flag.
export function decodeDayMask1812(byte: number): { days: string; holiday: boolean } {
  const mask = byte === 0xff ? 0 : byte;
  let days = '';
  for (let i = 0; i < 7; i++) {
    days += (mask & (0x80 >> i)) !== 0 ? DAY_LETTERS[i] : '-';
  }
  return { days, holiday: (mask & 0x01) !== 0 };
}

// Encodes a 7-char `SMTWTFS` day mask (any char other than `'-'` sets the bit) and holiday flag MSB-first.
export function encodeDayMask1812(days: string, holiday = false): number {
  const normalized = days.trim();
  if (normalized.length > 0 && normalized.length !== 7) {
    throw httpError(`Day mask "${days}" must be 7 characters in SMTWTFS order.`, 400);
  }
  let value = holiday ? 0x01 : 0;
  for (let i = 0; i < normalized.length; i++) {
    const ch = normalized[i];
    if (ch === undefined || ch === '-') continue;
    if (ch.toUpperCase() !== DAY_LETTERS[i]) {
      throw httpError(
        `Invalid day mask character "${ch}" at position ${i} (expected "${DAY_LETTERS[i]}" or "-").`,
        400,
      );
    }
    value |= 0x80 >> i;
  }
  return value;
}

// Decodes an MSB-first relay bitmask (`0x80 >> i`) into ascending relay indices `0..7`.
export function decodeRelayMask1812(byte: number): number[] {
  if (byte === 0xff) return [];
  const relays: number[] = [];
  for (let i = 0; i < SERIES1812_MAX_RELAYS; i++) {
    if ((byte & (0x80 >> i)) !== 0) relays.push(i);
  }
  return relays;
}

// Encodes ascending/arbitrary relay indices `0..7` into an MSB-first bitmask (`0x80 >> i`).
export function encodeRelayMask1812(relays: readonly number[]): number {
  let mask = 0;
  for (const relay of relays) {
    if (!Number.isInteger(relay) || relay < 0 || relay >= SERIES1812_MAX_RELAYS) {
      throw httpError(
        `1812 relay index must be 0..${SERIES1812_MAX_RELAYS - 1} (got ${relay}).`,
        400,
      );
    }
    mask |= 0x80 >> relay;
  }
  return mask;
}

// Formats an MSB-first relay bitmask as comma-separated relay indices (`''` when none).
export function formatRelayMask1812(byte: number): string {
  return decodeRelayMask1812(byte).join(',');
}

// Parses a comma-separated relay index string (`''` -> `0`) into an MSB-first relay bitmask.
export function parseRelayMask1812(value: string): number {
  const trimmed = value.trim();
  if (!trimmed) return 0;
  const relays = trimmed.split(',').map((part) => {
    const token = part.trim();
    if (!/^\d+$/.test(token)) throw httpError(`Invalid relay index "${token}".`, 400);
    return Number(token);
  });
  return encodeRelayMask1812(relays);
}

const DEFAULT_EXPANSION_RELAYS_1812 = SERIES1812_MAX_RELAYS - SERIES1812_BUILT_IN_RELAYS;

// Resolves total 1812 relay count (`2..8`) from base `data1812.bin[0x17C2]`; defaults to `8` (`6` expansion) when missing or out of range.
export function maxRelaysFromData1812(base: Buffer | null | undefined): number {
  if (!Buffer.isBuffer(base) || base.length <= EXPANSION_RELAY_COUNT_OFFSET)
    return SERIES1812_MAX_RELAYS;
  const raw = base[EXPANSION_RELAY_COUNT_OFFSET];
  if (raw === undefined) return SERIES1812_MAX_RELAYS;
  const expansion = raw <= DEFAULT_EXPANSION_RELAYS_1812 ? raw : DEFAULT_EXPANSION_RELAYS_1812;
  return SERIES1812_BUILT_IN_RELAYS + expansion;
}

// Decodes shared SOAP `GetRelays1812` / direct `01 10 03` MSB-first `stateByte` and expansion `errorByte`.
export function decode1812RelayBytes(
  stateByte: number,
  errorByte: number,
  maxRelays = SERIES1812_MAX_RELAYS,
  labels: Readonly<Record<string, string>> = {},
): RelayState1812[] {
  const count = Math.max(0, Math.min(SERIES1812_MAX_RELAYS, maxRelays));
  const out: RelayState1812[] = [];
  for (let i = 0; i < count; i++) {
    const bit = 0x80 >> i;
    const name = labels[String(i)] ?? '';
    if (i >= SERIES1812_BUILT_IN_RELAYS && (errorByte & bit) !== 0) {
      out.push({ relay: i, code: '2', state: 'Unknown', name });
      continue;
    }
    const active = (stateByte & bit) !== 0;
    out.push({ relay: i, code: active ? '1' : '0', state: active ? 'On' : 'Off', name });
  }
  return out;
}

// Decodes resident `+0x28` byte: bits `0..6` LSB-first `T0..T6`, bit `7` `MorH` (`1` = Hold, `0` = Momentary).
export function decodeTzMorh1812(byte: number): { timeZones: number[]; relayMode: RelayMode1812 } {
  const value = byte === 0xff ? 0 : byte;
  const timeZones: number[] = [];
  for (let i = 0; i < 7; i++) {
    if ((value & (1 << i)) !== 0) timeZones.push(i);
  }
  return { timeZones, relayMode: (value & 0x80) !== 0 ? 'hold' : 'momentary' };
}

// Validates 1812 `T0..T6` mutual exclusion (`T0` excludes `T1..T6`; `T1`/`T2` excludes `T3..T6`). Returns error text or `null`.
export function validateTimeZones1812(timeZones: readonly number[]): string | null {
  const seen = new Set<number>();
  for (const tz of timeZones) {
    if (!Number.isInteger(tz) || tz < 0 || tz > 6)
      return `Time zone index must be 0..6 (got ${tz}).`;
    if (seen.has(tz)) return `Duplicate time zone index T${tz}.`;
    seen.add(tz);
  }
  if (seen.has(0) && seen.size > 1) return 'T0 cannot be combined with T1..T6.';
  const hasT12 = seen.has(1) || seen.has(2);
  const hasT36 = seen.has(3) || seen.has(4) || seen.has(5) || seen.has(6);
  if (hasT12 && hasT36) return 'T1/T2 cannot be combined with T3..T6.';
  return null;
}

// Encodes `T0..T6` (LSB-first bits `0..6`) and `relayMode` (bit `7` = Hold) into the resident `+0x28` byte.
export function encodeTzMorh1812(timeZones: readonly number[], relayMode: RelayMode1812): number {
  const err = validateTimeZones1812(timeZones);
  if (err) throw httpError(err, 400);
  let byte = relayMode === 'hold' ? 0x80 : 0;
  for (const tz of timeZones) byte |= 1 << tz;
  return byte;
}

// Decodes `TalkTime` byte at `0x0023` as true total seconds (`0..255`; valid board range `0:10..4:15` = `10..255`).
export function decodeTalkTime1812(byte: number): TalkTime1812 {
  const totalSeconds = Math.max(0, Math.min(255, byte));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return { minutes, seconds, totalSeconds, text: `${minutes}:${pad2(seconds)}` };
}

// Encodes `TalkTime` at `0x0023` as true total seconds (`10..255`, i.e. `0:10..4:15`; rejects `< 0:10` and `> 4:15`).
export function encodeTalkTime1812(minutes: number, seconds: number): number {
  if (
    !Number.isInteger(minutes) ||
    minutes < 0 ||
    !Number.isInteger(seconds) ||
    seconds < 0 ||
    seconds > 59
  ) {
    throw httpError(`Invalid talk time ${minutes}:${pad2(seconds)} (seconds must be 0..59).`, 400);
  }
  const totalSeconds = minutes * 60 + seconds;
  if (totalSeconds < 10 || totalSeconds > 255) {
    throw httpError(
      `Talk time must be between 0:10 and 4:15 (got ${minutes}:${pad2(seconds)}).`,
      400,
    );
  }
  return totalSeconds;
}

// Decodes an inverted 1812 boolean flag (`IntercomMode`, `SlaveMode`, `MultipleSystem`): `0` = true, non-zero = false.
export const decodeInvertedBool1812 = (byte: number): boolean => byte === 0;

// Encodes an inverted 1812 boolean flag (`true` -> `0`, `false` -> `1`).
export const encodeInvertedBool1812 = (value: boolean): number => (value ? 0 : 1);

// Decodes a standard 1812 boolean flag (`0` = false, non-zero = true).
export const decodeBool1812 = (byte: number): boolean => byte !== 0;

// Encodes a standard 1812 boolean flag (`true` -> `1`, `false` -> `0`).
export const encodeBool1812 = (value: boolean): number => (value ? 1 : 0);

// Maps the board-stored magic `DSLUserPsswrd` back to `"CellPass"`.
export const decodeCellPass1812 = (boardValue: string): string =>
  boardValue === CELL_PASS_BOARD ? CELL_PASS_PLAIN : boardValue;

// Maps `"CellPass"` to the 16-byte literal stored at `0x17AF..0x17BE`.
export const encodeCellPass1812 = (plainValue: string): string =>
  plainValue === CELL_PASS_PLAIN ? CELL_PASS_BOARD : plainValue;

// Decodes the 2-byte LE Master Code at `0x0000..0x0001` as a zero-padded decimal string (`0x0007` -> `"0007"`).
export function decodeMasterCode1812(buf: Buffer): string {
  return String(buf.readUInt16LE(MASTER_CODE_OFFSET)).padStart(4, '0');
}

// Writes a decimal Master Code (`0..65535`) as uint16 LE at `0x0000..0x0001`. It must accept every uint16 the decoder
// can return: round-trip checks re-encode decoded board bytes, so a narrower range would lock a board holding a word
// above 9999 (e.g. `0xFFFF`). Login and transports enforce `^\d{4}$` and settings refuse it before this is reached.
export function encodeMasterCode1812(buf: Buffer, code: string): void {
  const trimmed = code.trim();
  if (!/^\d+$/.test(trimmed)) throw httpError('Master Code must be digits only.', 400);
  const value = Number(trimmed);
  if (!Number.isInteger(value) || value < 0 || value > 0xffff) {
    throw httpError(`Master Code must be 0..65535 (got "${trimmed}").`, 400);
  }
  buf.writeUInt16LE(value, MASTER_CODE_OFFSET);
}

// Reads the 21-byte opcode-`0x19` `Troubleshooting` tail (`0x17D4..0x17E8`).
export function decodeTroubleshooting1812(buf: Buffer): Troubleshooting1812 {
  const portRaw = buf.readUInt16BE(TROUBLESHOOTING_OFFSET + 12);
  const macStart = TROUBLESHOOTING_OFFSET + 15;
  const macAddress = allBytesEqual(buf, macStart, macStart + 6, DATA1812_FILL_BYTE)
    ? ''
    : Array.from({ length: 6 }, (_, i) =>
        (buf[macStart + 5 - i] ?? 0).toString(16).padStart(2, '0').toUpperCase(),
      ).join(':');
  return {
    ipAddress: readIpv41812(buf, TROUBLESHOOTING_OFFSET),
    gatewayAddress: readIpv41812(buf, TROUBLESHOOTING_OFFSET + 4),
    mask: readIpv41812(buf, TROUBLESHOOTING_OFFSET + 8),
    portNumber: portRaw === EMPTY_UINT16_1812 ? null : portRaw,
    multipleSystem: decodeInvertedBool1812(buf[TROUBLESHOOTING_OFFSET + 14] ?? 0),
    macAddress,
  };
}

// Marks every byte decoded by the 1812 codec. Unmapped gaps, read-only `0x0041`/`0x17C0`, per-slot `+0x29..+0x2A`,
// and empty resident slots (when `buf` is provided) stay 0 so `extraBytes1812` preserves raw board bytes verbatim.
export function coveredOffsets1812(buf?: Buffer): Uint8Array {
  const covered = new Uint8Array(DATA1812_SIZE);
  const mark = (from: number, to: number): void => {
    covered.fill(1, from, Math.min(to, DATA1812_SIZE));
  };
  mark(MASTER_CODE_OFFSET, MASTER_CODE_OFFSET + MASTER_CODE_SIZE); // 0x0000..0x0001
  mark(DOUBLE_RING_OFFSET, TCP_SUPPORT_OFFSET); // 0x000B..0x0040 (excludes read-only 0x0041 TCPSupport)
  mark(PASSWORD_OFFSET, ACTIVE_FC_OFFSET + 1); // 0x0042..0x0048 (includes Password 0x0042..0x0047)
  mark(RELAYS_OFFSET, EMAIL_SMTP_PORT_OFFSET + 2); // 0x0110..0x0238
  mark(TX_NOTIFY_OFFSET, TX_NOTIFY_OFFSET + TX_NOTIFY_COUNT); // 0x023B..0x026F
  mark(DEV_NOTIFY_OFFSET, RESIDENTS_OFFSET); // 0x02D1..0x06C0
  for (let slot = 0; slot < RESIDENT_SLOT_COUNT; slot++) {
    const start = RESIDENTS_OFFSET + slot * RESIDENT_STRIDE;
    if (buf) {
      const devTypeByte = buf[start + RESIDENT_DEV_TYPE_OFF];
      const dirCodeByte = buf[start + RESIDENT_DIR_CODE_OFF];
      if (
        devTypeByte === DATA1812_FILL_BYTE &&
        (dirCodeByte === 0x00 || dirCodeByte === DATA1812_FILL_BYTE)
      )
        continue;
    }
    mark(start, start + RESIDENT_PAD_OFF); // +0x00..+0x28, leaving +0x29..+0x2A preserved
  }
  mark(GMT_OFFSET_OFFSET, REBOOT_REQUIRED_OFFSET); // 0x178D..0x17BF (excludes read-only 0x17C0 RebootRequired)
  mark(CALLER_ID_ENABLED_OFFSET, ACCOUNT_NAME_OFFSET + ACCOUNT_NAME_SIZE); // 0x17C1..0x17D1
  return covered;
}

// Extracts every unmapped non-`0xFF` byte run as `{ "0049": "0102..." }` for lossless rebuild/storage.
export function extraBytes1812(buf: Buffer): Record<string, string> {
  assertData1812(buf);
  const covered = coveredOffsets1812(buf);
  const out: Record<string, string> = {};
  const isOdd = (offset: number): boolean =>
    covered[offset] === 0 && buf[offset] !== DATA1812_FILL_BYTE;
  for (let offset = 0; offset < DATA1812_SIZE; offset++) {
    if (!isOdd(offset)) continue;
    let end = offset + 1;
    while (end < DATA1812_SIZE && isOdd(end)) end++;
    out[hexOffset(offset)] = buf.toString('hex', offset, end);
    offset = end;
  }
  return out;
}

// Writes preserved unmapped byte runs from `extraBytes1812` back into a `data1812.bin` buffer.
export function applyExtraBytes1812(buf: Buffer, extra: Record<string, string> | undefined): void {
  if (!extra) return;
  for (const [offsetHex, bytesHex] of Object.entries(extra)) {
    const offset = Number.parseInt(offsetHex, 16);
    if (!Number.isInteger(offset) || offset < 0 || offset >= DATA1812_SIZE) continue;
    const raw = Buffer.from(bytesHex, 'hex');
    if (offset + raw.length <= DATA1812_SIZE) raw.copy(buf, offset);
  }
}

function isIgnoredOffset(
  offset: number,
  ignoreRanges: readonly (readonly [number, number])[],
): boolean {
  for (const [start, end] of ignoreRanges) {
    if (offset >= start && offset < end) return true;
  }
  return false;
}

// Compares two 6,144-byte `data1812.bin` buffers, skipping any `[start, end)` ignore ranges.
export function diffBuffers1812(
  a: Buffer,
  b: Buffer,
  ignoreRanges: readonly (readonly [number, number])[] = [],
): DiffResult1812 {
  const length = Math.max(a.length, b.length);
  let bytes = 0;
  const offsets: string[] = [];
  for (let i = 0; i < length; i++) {
    if (a[i] === b[i]) continue;
    if (ignoreRanges.length > 0 && isIgnoredOffset(i, ignoreRanges)) continue;
    bytes++;
    if (offsets.length < MAX_REPORTED_OFFSETS) offsets.push(hexOffset(i));
  }
  return { ok: bytes === 0, bytes, offsets };
}

// Builds a 96-byte change map (`1` per 64-byte block that differs between `base` and `built`).
export function blockMap1812(base: Buffer, built: Buffer): Buffer {
  assertData1812(base);
  assertData1812(built);
  const map = Buffer.alloc(DATA1812_BLOCK_COUNT, 0);
  for (let block = 0; block < DATA1812_BLOCK_COUNT; block++) {
    const start = block * DATA1812_BLOCK_SIZE;
    if (
      !base
        .subarray(start, start + DATA1812_BLOCK_SIZE)
        .equals(built.subarray(start, start + DATA1812_BLOCK_SIZE))
    ) {
      map[block] = 1;
    }
  }
  return map;
}

// Scrambles only covered offsets (leaving unmapped gaps, read-only bytes, and empty slots intact), runs `rebuild`, and asserts byte-exact equality.
export function checkRoundTrip1812(
  base: Buffer,
  rebuild: (scrambled: Buffer) => Buffer,
): DiffResult1812 {
  assertData1812(base);
  const covered = coveredOffsets1812(base);
  const scrambled = Buffer.from(base);
  for (let i = 0; i < DATA1812_SIZE; i++) {
    if (covered[i] !== 0) scrambled[i] = SCRAMBLE_BYTE;
  }
  const built = rebuild(scrambled);
  return diffBuffers1812(base, built);
}

// Runs `rebuildFromBlank` against a fresh `0xFF`-filled image and asserts byte-exact equality with `base`.
export function checkRebuild1812(
  base: Buffer,
  rebuildFromBlank: (blank: Buffer) => Buffer,
): DiffResult1812 {
  assertData1812(base);
  const built = rebuildFromBlank(blankData1812());
  return diffBuffers1812(base, built);
}
