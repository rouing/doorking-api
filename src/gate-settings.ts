import { allFF, bcd, BLOCK_SIZE } from './board-files.ts';
import {
  DISPLAY_LINES_OFFSET,
  HOLIDAY_OFFSET,
  HOLIDAY_ROWS,
  RELAY1_RANGE_TO_MIRROR,
} from './board-offsets.ts';
import { settingRequires } from './board-profiles.ts';
import { httpError } from './errors.ts';
import type {
  GateCapabilities,
  GateSettingKind,
  GateSettingOption,
  SettingDormancy,
} from './types.ts';

/**
 * Gate settings read directly from names.bin (positions from DoorKing32's send builder, FUN_004aad40).
 * Only fields whose position and encoding are confirmed are editable; the rest are shown read-only.
 */

/**
 * maxLength: text types only, the most characters a user may enter (client input limit). checkEdit: a further rule for
 * a value a user sets (throws when invalid), applied only when the value changes the stored bytes; encode itself takes
 * every value decode gives, so pulled files rebuild exactly.
 */
interface FieldType {
  size: number;
  kind: GateSettingKind;
  decode: (b: Buffer) => string;
  encode?: (v: string) => Buffer;
  unusedAs?: string;
  maxLength?: number;
  min?: number;
  max?: number;
  options?: GateSettingOption[];
  checkEdit?: (v: string) => void;
}
interface GateSettingField {
  key: string;
  group: string;
  name: string;
  offset: number;
  type: FieldType;
  editable?: boolean;
  secret?: boolean;
  note?: string;
}
export interface GateSetting {
  key: string;
  group: string;
  name: string;
  offset: number;
  size: number;
  value: string;
  editable: boolean;
  secret: boolean;
  note: string | null;
  maxLength: number | null;
  kind: GateSettingKind;
  min?: number;
  max?: number;
  options?: GateSettingOption[];
  minFwRev?: number;
  maxFwRev?: number;
  help?: string;
  /** The capability the gate needs for this setting; clients hide the field when it is false. */
  requires?: keyof GateCapabilities;
  /** Pure dormancy annotation when this setting's stored value is currently inactive. */
  dormant?: SettingDormancy;
}

const toBcd = (value: number): number => (Math.floor(value / 10) << 4) | (value % 10);

/** Formats bytes that a field codec cannot round-trip cleanly into a verbatim raw token. */
export const rawToken = (buffer: Buffer): string =>
  buffer.length === 1 ? `? (0x${(buffer[0] ?? 0).toString(16)})` : `? (${buffer.toString('hex')})`;

/**
 * The bytes of a "? (0x7)" or "? (005da0013491)" value (shown for bytes a type can't name), or null.
 *
 * @param v - `string` value.
 * @param size - Byte length or count.
 * @returns `Buffer | null` result.
 */
export function rawValue(v: string, size: number): Buffer | null {
  const match = /^\? \((0x)?([0-9a-f]+)\)$/i.exec(v);
  const digits = match?.[2];
  if (!match || !digits) return null;
  if (match[1])
    return size === 1 && digits.length <= 2 ? Buffer.from([parseInt(digits, 16)]) : null;
  return digits.length === size * 2 ? Buffer.from(digits, 'hex') : null;
}

// Wraps decode/encode so decode -> encode is always an exact byte identity (off-canon bytes stay as `? (...)`).
function fieldType(type: FieldType): FieldType {
  const { size, decode, encode, unusedAs } = type;
  if (!encode) return type;
  return {
    ...type,
    decode: (buffer) => {
      if (unusedAs !== undefined && allFF(buffer)) return unusedAs;
      const value = decode(buffer);
      try {
        if (encode(value).equals(buffer)) return value;
      } catch {
        /* non-invertible decoded value falls back to raw token */
      }
      return rawToken(buffer);
    },
    encode: (value) => {
      const raw = rawValue(value, size);
      if (raw) return raw;
      return encode(value);
    },
  };
}

/** Field types: size in bytes, decode(bytes) -> string, encode(string) -> Buffer (throws when invalid). */
const TYPES = {
  /** Space-padded text of `size` bytes, optionally capped at `max` usable input characters (e.g. marquee slot). */
  text: (size: number, max = size): FieldType =>
    fieldType({
      size,
      kind: 'text',
      maxLength: max,
      decode: (buffer) => buffer.toString('latin1').trimEnd(),
      encode: (value) => {
        if (value.length > size || !/^[\x20-\x7e]*$/.test(value))
          throw new Error(`up to ${size} printable characters`);
        return Buffer.from(value.padEnd(size), 'latin1');
      },
      ...(max < size && {
        checkEdit: (value) => {
          if (value.length > max || !/^[\x20-\x7e]*$/.test(value))
            throw new Error(`up to ${max} printable characters`);
        },
      }),
    }),
  tone: fieldType({
    size: 1,
    kind: 'number',
    min: 1,
    max: 9,
    decode: (buffer) => {
      const b0 = buffer[0] ?? 0xff;
      return b0 >= 1 && b0 <= 9 ? String(b0) : '';
    },
    encode: (value) => {
      if (value === '') return Buffer.from([0xff]);
      if (!/^[1-9]$/.test(value)) throw new Error('a digit 1-9, or blank for none');
      return Buffer.from([Number(value)]);
    },
  }),
  digit: fieldType({
    size: 1,
    kind: 'number',
    min: 0,
    max: 9,
    decode: (buffer) => {
      const b0 = buffer[0] ?? 0xff;
      return b0 <= 9 ? String(b0) : '';
    },
    encode: (value) => {
      if (value === '') return Buffer.from([0xff]);
      if (!/^[0-9]$/.test(value)) throw new Error('a digit 0-9, or blank for none');
      return Buffer.from([Number(value)]);
    },
  }),
  code4: fieldType({
    size: 2,
    kind: 'text',
    decode: (buffer) => bcd(buffer) ?? '',
    encode: (value) => {
      if (value === '') return Buffer.from([0xff, 0xff]);
      if (!/^\d{4}$/.test(value)) throw new Error('4 digits, or blank');
      return Buffer.from(value, 'hex');
    },
  }),
  holiday: fieldType({
    size: 2,
    kind: 'monthDay',
    decode: (buffer) => {
      const month = bcd(buffer.subarray(0, 1));
      const day = bcd(buffer.subarray(1, 2));
      return month && day ? `${Number(month)}/${Number(day)}` : '';
    },
    encode: (value) => {
      if (value === '') return Buffer.from([0xff, 0xff]);
      const match = /^(\d{1,2})\/(\d{1,2})$/.exec(value);
      const m = match?.[1];
      const d = match?.[2];
      if (!m || !d || +m < 1 || +m > 12 || +d < 1 || +d > 31)
        throw new Error('month/day such as 12/25, or blank');
      return Buffer.from([toBcd(+m), toBcd(+d)]);
    },
  }),
  digits: (size: number): FieldType => ({
    size,
    kind: 'text',
    decode: (buffer) =>
      [...buffer].map((byte) => (byte <= 9 ? String(byte) : byte === 0x0a ? '0' : '')).join(''),
  }),
  /** Talk time: one byte of seconds (DoorKing32 writes minutes * 60 + seconds), shown as m:ss. 0xFF = unset. */
  seconds: fieldType({
    size: 1,
    kind: 'text',
    decode: (buffer) => {
      const b0 = buffer[0] ?? 0xff;
      return b0 === 0xff ? '' : `${Math.floor(b0 / 60)}:${String(b0 % 60).padStart(2, '0')}`;
    },
    encode: (value) => {
      if (value.trim() === '') return Buffer.from([0xff]);
      // eslint-disable-next-line security/detect-unsafe-regex -- bounded m:ss duration regex
      const match = /^(?:(\d{1,2}):)?(\d{1,3})$/.exec(value.trim());
      const secs = match ? Number(match[1] || 0) * 60 + Number(match[2]) : NaN;
      if (
        !match ||
        (match[1] !== undefined && Number(match[2]) > 59) ||
        !(secs >= 0 && secs <= 254)
      ) {
        throw new Error('m:ss (or seconds) from 0:00 to 4:14');
      }
      return Buffer.from([secs]);
    },
  }),
  /** Relay strike time in seconds. DoorKing32 takes two digits, so an edit is 0-99; a stored byte above 99 reads as is. */
  byte: fieldType({
    size: 1,
    kind: 'number',
    min: 0,
    max: 99,
    decode: (buffer) => String(buffer[0]),
    encode: (value) => {
      if (!/^\d{1,3}$/.test(value) || Number(value) > 255) throw new Error('a number 0-255');
      return Buffer.from([Number(value)]);
    },
    checkEdit: (value) => {
      if (!/^\d{1,3}$/.test(value) || Number(value) > 99) throw new Error('a number 0-99');
    },
  }),
  /** Facility code: 16-bit big-endian, 0xFFFF = blank. */
  code16: fieldType({
    size: 2,
    kind: 'number',
    min: 0,
    max: 65535,
    decode: (buffer) => (allFF(buffer) ? '' : String(((buffer[0] ?? 0) << 8) | (buffer[1] ?? 0))),
    encode: (value) => {
      if (value === '') return Buffer.from([0xff, 0xff]);
      if (!/^\d{1,5}$/.test(value) || Number(value) > 65535)
        throw new Error('a number 0-65535, or blank');
      return Buffer.from([(Number(value) >> 8) & 0xff, Number(value) & 0xff]);
    },
  }),
  /** Facility code: stored like code16, but valid codes are 000-255 (DoorKing manual 3.7.1). */
  facility: fieldType({
    size: 2,
    kind: 'number',
    min: 0,
    max: 255,
    decode: (buffer) => (allFF(buffer) ? '' : String(((buffer[0] ?? 0) << 8) | (buffer[1] ?? 0))),
    encode: (value) => {
      if (value === '') return Buffer.from([0xff, 0xff]);
      if (!/^\d{1,3}$/.test(value) || Number(value) > 255)
        throw new Error('a facility code 0-255, or blank');
      return Buffer.from([0, Number(value)]);
    },
  }),
  /** On/off flag where 0x00 = on and 0xFF = off (facility codes enable). */
  onoff: fieldType({
    size: 1,
    kind: 'bool',
    decode: (buffer) => (buffer[0] === 0xff ? 'No' : 'Yes'),
    encode: (value) => Buffer.from([/^(yes|on|1|true)$/i.test(value) ? 0x00 : 0xff]),
  }),
  /** Hold-open time: hour byte (0x80 set, 0x20 PM, low 5 = BCD hour 1-12) + BCD minute. Value is 24h "HH:MM". */
  holdTime: fieldType({
    size: 2,
    kind: 'time',
    decode: (buffer) => {
      const b0 = buffer[0] ?? 0xff;
      if (b0 === 0xff) return '';
      const h12 = bcd(Buffer.from([b0 & 0x1f]));
      const min = bcd(buffer.subarray(1, 2));
      if (h12 === null || min === null) return '';
      const h24 = (Number(h12) % 12) + (b0 & 0x20 ? 12 : 0);
      return `${String(h24).padStart(2, '0')}:${min.padStart(2, '0')}`;
    },
    encode: (value) => {
      if (value === '') return Buffer.from([0xff, 0xff]);
      const match = /^(\d{1,2}):(\d{2})$/.exec(value);
      const hh = match?.[1];
      const mm = match?.[2];
      if (!hh || !mm || +hh > 23 || +mm > 59) throw new Error('time as HH:MM (24-hour), or blank');
      const h24 = +hh;
      const h12 = h24 % 12 || 12;
      return Buffer.from([0x80 | (h24 >= 12 ? 0x20 : 0) | toBcd(h12), toBcd(+mm)]);
    },
  }),
  /**
   * Day mask: bit 7 = Sun … bit 1 = Sat, as a 7-char "0"/"1" string. 0xFF = not set: '' (kept apart from 0x00, no days).
   */
  dayMask: fieldType({
    size: 1,
    kind: 'bitMask',
    decode: (buffer) => {
      const b0 = buffer[0] ?? 0xff;
      return b0 === 0xff
        ? ''
        : Array.from({ length: 7 }, (_, day) => (b0 & (1 << (7 - day)) ? '1' : '0')).join('');
    },
    encode: (value) => {
      if (value === '') return Buffer.from([0xff]);
      let byte = 0;
      for (let d = 0; d < 7; d++) if (value[d] === '1') byte |= 1 << (7 - d);
      return Buffer.from([byte]);
    },
    checkEdit: (value) => {
      if (value !== '' && !/^[01]{7}$/.test(value))
        throw new Error('7 characters of 0 and 1, Sun to Sat, or blank');
    },
  }),
  /** Elevator bitmap: elevator e (1-8) is bit (e-1). Value is an 8-char "0"/"1" string. 0x00 = none. */
  elevatorMask: fieldType({
    size: 1,
    kind: 'bitMask',
    decode: (buffer) => {
      const b0 = buffer[0] ?? 0;
      return Array.from({ length: 8 }, (_, elevator) => (b0 & (1 << elevator) ? '1' : '0')).join(
        '',
      );
    },
    encode: (value) => {
      let byte = 0;
      for (let e = 0; e < 8; e++) if (value[e] === '1') byte |= 1 << e;
      return Buffer.from([byte]);
    },
    checkEdit: (value) => {
      if (!/^[01]{8}$/.test(value)) throw new Error('8 characters of 0 and 1');
    },
  }),
  /** Elevator hold time: one byte of seconds, 0xFF = unset. */
  elevatorSeconds: fieldType({
    size: 1,
    kind: 'number',
    min: 0,
    max: 254,
    decode: (buffer) => (buffer[0] === 0xff ? '' : String(buffer[0])),
    encode: (value) => {
      if (value === '') return Buffer.from([0xff]);
      if (!/^\d{1,3}$/.test(value) || Number(value) > 254)
        throw new Error('seconds 0-254, or blank');
      return Buffer.from([Number(value)]);
    },
  }),
  /**
   * Security relays: 3 bytes (big-endian), relay r (0-18) at bit (r+5). Value is a 19-char "0"/"1" string.
   * All-0xFF is the unused-record filler (bits 0-4 can never be a real relay), so it reads as none.
   */
  relayMask: fieldType({
    size: 3,
    kind: 'bitMask',
    unusedAs: '0'.repeat(19),
    decode: (buffer) => {
      const v = ((buffer[0] ?? 0) << 16) | ((buffer[1] ?? 0) << 8) | (buffer[2] ?? 0);
      return Array.from({ length: 19 }, (_, relay) => (v & (1 << (relay + 5)) ? '1' : '0')).join(
        '',
      );
    },
    encode: (value) => {
      let bits = 0;
      for (let r = 0; r < 19; r++) if (value[r] === '1') bits |= 1 << (r + 5);
      return Buffer.from([(bits >> 16) & 0xff, (bits >> 8) & 0xff, bits & 0xff]);
    },
    checkEdit: (value) => {
      if (!/^[01]{19}$/.test(value)) throw new Error('19 characters of 0 and 1');
    },
  }),
  /**
   * Security floors: 8 bytes, floor f (1-64) at byte (7 - (f-1)>>3) of this field, bit (f-1)&7.
   * Value is a comma-separated list of floor numbers. All-0xFF is the unused-record filler (reads as none).
   */
  floorMask: fieldType({
    size: 8,
    kind: 'floorMask',
    unusedAs: '',
    decode: (buffer) => {
      const floors: number[] = [];
      for (let f = 1; f <= 64; f++)
        if ((buffer[7 - ((f - 1) >> 3)] ?? 0) & (1 << ((f - 1) & 7))) floors.push(f);
      return floors.join(',');
    },
    encode: (value) => {
      const buf = Buffer.alloc(8, 0);
      for (const part of value
        .split(',')
        .map((piece) => piece.trim())
        .filter(Boolean)) {
        const floor = Number(part);
        if (!Number.isInteger(floor) || floor < 1 || floor > 64)
          throw new Error('floors 1-64, comma-separated');
        const idx = 7 - ((floor - 1) >> 3);
        buf[idx] = (buf[idx] ?? 0) | (1 << ((floor - 1) & 7));
      }
      return buf;
    },
  }),
  /** One choice stored as a byte: names[0] = 0xFF, names[i] = i. */
  choice: (names: string[]): FieldType =>
    fieldType({
      size: 1,
      kind: 'enum',
      options: names.map((v) => ({ value: v, label: v })),
      decode: (buffer) => {
        const b0 = buffer[0] ?? 0xff;
        return b0 === 0xff ? (names[0] ?? '') : (names[b0] ?? '');
      },
      encode: (value) => {
        const i = names.indexOf(value);
        if (i < 0) throw new Error(`one of ${names.join(', ')}`);
        return Buffer.from([i === 0 ? 0xff : i]);
      },
    }),
  /**
   * Read-only (written back only from the stored value, never edited). The read-only types encode every value
   * they decode, "? (...)" included, so the files rebuild exactly. A flag DoorKing32 writes like a digit:
   * 0x01 = on, 0x0A (digit 0) = off.
   */
  digitFlag: (on: string, off: string): FieldType =>
    fieldType({
      size: 1,
      kind: 'text',
      decode: (buffer) => {
        const b0 = buffer[0] ?? 0xff;
        return b0 === 0x01 ? on : b0 === 0x0a ? off : '';
      },
      encode: (value) => {
        if (value === on) return Buffer.from([0x01]);
        if (value === off) return Buffer.from([0x0a]);
        if (value === '') return Buffer.from([0xff]);
        throw new Error(`${on}, ${off} or blank`);
      },
    }),
  /** Read-only. One byte naming a value (names[byte]); 0xFF = none. */
  named: (names: Record<number, string>): FieldType =>
    fieldType({
      size: 1,
      kind: 'text',
      decode: (buffer) => {
        const b0 = buffer[0] ?? 0xff;
        return b0 === 0xff ? '' : (names[b0] ?? '');
      },
      encode: (value) => {
        const i = Object.entries(names).find(([, label]) => label === value)?.[0];
        if (i !== undefined) return Buffer.from([Number(i)]);
        if (value === '') return Buffer.from([0xff]);
        throw new Error(`one of ${Object.values(names).join(', ')}, or blank`);
      },
    }),
  /** Read-only. A Unix time, 4 bytes little-endian, shown as "YYYY-MM-DD HH:MM:SS UTC". All 0xFF = none. */
  unixTime: fieldType({
    size: 4,
    kind: 'text',
    decode: (buffer) => {
      const seconds = buffer.readUInt32LE(0);
      if (seconds < 946684800 || seconds >= 4102444800) return '';
      return `${new Date(seconds * 1000).toISOString().slice(0, 19).replace('T', ' ')} UTC`;
    },
    encode: (value) => {
      if (value === '') return Buffer.alloc(4, 0xff);
      const match = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}) UTC$/.exec(value);
      const seconds = match ? Date.parse(`${match[1]}T${match[2]}Z`) / 1000 : NaN;
      if (!match || !Number.isInteger(seconds) || seconds < 946684800 || seconds >= 4102444800) {
        throw new Error('a time as YYYY-MM-DD HH:MM:SS UTC, or blank');
      }
      const b = Buffer.alloc(4);
      b.writeUInt32LE(seconds, 0);
      return b;
    },
  }),
  /**
   * Read-only. The system memory (number of directory codes), from the two 24-bit big-endian end addresses
   * DoorKing32 writes: the directory area's (0xF80 + memory * 20), then phone.bin's (0x10D80 + memory * 10).
   */
  memorySize: fieldType({
    size: 6,
    kind: 'number',
    decode: (buffer) => {
      if (allFF(buffer)) return '';
      const index = (buffer.readUIntBE(0, 3) - 0xf80) / 20;
      return Number.isInteger(index) &&
        index > 0 &&
        buffer.readUIntBE(3, 3) === 0x10d80 + index * 10
        ? String(index)
        : '';
    },
    encode: (value) => {
      if (value === '') return Buffer.alloc(6, 0xff);
      if (/^\d{1,5}$/.test(value) && +value > 0) {
        const b = Buffer.alloc(6);
        b.writeUIntBE(0xf80 + +value * 20, 0, 3);
        b.writeUIntBE(0x10d80 + +value * 10, 3, 3);
        return b;
      }
      throw new Error('a memory size such as 3000, or blank');
    },
  }),
  /**
   * Anti-pass back relay row: up to 10 relay numbers (0-18), sorted, 0xFF = empty. Value is a comma-separated list.
   */
  relayList: fieldType({
    size: 10,
    kind: 'relayMask',
    decode: (buffer) => {
      const list = [...buffer].filter((byte) => byte !== 0xff);
      if (list.some((byte) => byte > 18)) return '';
      return [...new Set(list)].sort((a, b) => a - b).join(',');
    },
    encode: (value) => {
      const list = [
        ...new Set(
          value
            .split(',')
            .map((part) => part.trim())
            .filter(Boolean)
            .map(Number),
        ),
      ];
      if (list.some((relay) => !Number.isInteger(relay) || relay < 0 || relay > 18))
        throw new Error('relays 0-18, comma-separated');
      if (list.length > 10) throw new Error('up to 10 relays');
      const buf = Buffer.alloc(10, 0xff);
      list
        .sort((a, b) => a - b)
        .forEach((relay, i) => {
          buf[i] = relay;
        });
      return buf;
    },
  }),
  /**
   * Re-Sync List: enable byte (0x00 = on) + 5 big-endian numbers (0x0000 = empty box); all 0xFF when off.
   * Value is '' when off, else the 5 boxes comma-separated (blank boxes allowed).
   */
  resyncList: fieldType({
    size: 11,
    kind: 'text',
    decode: (buffer) =>
      buffer[0] === 0xff
        ? ''
        : Array.from({ length: 5 }, (_, i) => {
            const number = ((buffer[1 + i * 2] ?? 0) << 8) | (buffer[2 + i * 2] ?? 0);
            return number && number !== 0xffff ? String(number) : '';
          }).join(','),
    encode: (value) => {
      const buf = Buffer.alloc(11, 0xff);
      if (value === '') return buf;
      const slots = value.split(',').map((part) => part.trim());
      if (slots.length !== 5)
        throw new Error('5 comma-separated boxes (blank allowed), or blank for off');
      buf[0] = 0;
      slots.forEach((slot, i) => {
        if (slot !== '' && (!/^\d{1,5}$/.test(slot) || +slot < 1 || +slot > 65535))
          throw new Error('numbers 1-65535, or blank');
        const number = slot === '' ? 0 : +slot;
        buf[1 + i * 2] = number >> 8;
        buf[2 + i * 2] = number & 0xff;
      });
      return buf;
    },
  }),
  /**
   * Scheduled re-sync days: 7 bytes Sun..Sat; day d (0=Sun..6=Sat) at byte d holds (d+1) (0x01..0x07) when ticked,
   * 0xFF when not (DoorKing32 FUN_004aa810 / FUN_005582..). Value is a 7-char "0"/"1" string, Sun..Sat, or
   * "? (...)" when a byte is neither, so the bytes are written back as pulled.
   */
  dayList: fieldType({
    size: 7,
    kind: 'bitMask',
    decode: (buffer) =>
      buffer.every((byte, day) => byte === 0xff || byte === day + 1)
        ? Array.from({ length: 7 }, (_, day) => (buffer[day] === 0xff ? '0' : '1')).join('')
        : '',
    encode: (value) => {
      const buf = Buffer.alloc(7, 0xff);
      for (let d = 0; d < 7; d++) if (value[d] === '1') buf[d] = d + 1;
      return buf;
    },
    checkEdit: (value) => {
      if (!/^[01]{7}$/.test(value)) throw new Error('7 characters of 0 and 1, Sun to Sat');
    },
  }),
};

const DISPLAY_LINE_NAMES = [
  'User message line 1',
  'User message line 2',
  'User message line 3',
  'User message line 4',
  'Instructions line 1',
  'Instructions line 2',
  'Instructions line 3',
  'Instructions line 4',
];
const TONES = [
  ['Momentary', 'ToneMomentary'],
  ['Hold', 'ToneHold'],
  ['Release', 'ToneRelease'],
  ['Hold 1 Hr', 'ToneHold1Hr'],
];
const TONE_OFFSETS: Record<number, number> = { 0: 0x58, 1: 0x07, 2: 0x0b };

/** key, group, name, offset, type, editable, secret, note. */
const FIELDS: GateSettingField[] = [
  {
    key: 'masterCode',
    group: 'System',
    name: 'Master code',
    offset: 0x00,
    type: TYPES.digits(4),
    secret: true,
  },
  {
    key: 'talkTime',
    group: 'System',
    name: 'Talk time (m:ss)',
    offset: 0x10,
    type: TYPES.seconds,
    editable: true,
  },
  // "Dial _ First, then Dial Phone Number": 0xFF = none, else the digit 0-9 (confirmed with 9, 0 and blank).
  {
    key: 'outsideLineDigit',
    group: 'System',
    name: 'Outside line digit (dialed before the phone number)',
    offset: 0x1d,
    type: TYPES.digit,
    editable: true,
  },
  // From the decompiled DoorKing32 (send builders FUN_004aad40 / FUN_004b0020, settings report FUN_0050e9d0, receive
  // checks FUN_0045b490), checked against a pull; read-only until confirmed by one-change diffs.
  {
    key: 'dialType',
    group: 'System',
    name: 'Dial type',
    offset: 0x0f,
    type: TYPES.digitFlag('Rotary', 'Tone'),
  },
  {
    key: 'multipleSystems',
    group: 'System',
    name: 'Multiple systems (sharing the resident database)',
    offset: 0x06,
    type: TYPES.digitFlag('Yes', 'No'),
  },
  {
    key: 'systemMemory',
    group: 'System',
    name: 'System memory',
    offset: 0xbf,
    type: TYPES.memorySize,
  },
  // The board's memory chips; DoorKing32 writes its MemPLUS choice (0/1) here, and on a receive expects 0x05 for an
  // anti-pass back account, 0x01 for MemPLUS, 0x00 otherwise.
  {
    key: 'memoryChips',
    group: 'System',
    name: 'Memory chips (reported by the gate)',
    offset: 0xfb,
    type: TYPES.named({ 0: 'Standard', 1: 'MemPLUS', 5: 'Anti-pass back' }),
  },
  // Written by the program that last sent to the gate; DoorKing32 compares them on a receive and switches to
  // "Send All Data because another PC has downloaded to this System" when they differ from its own copy.
  {
    key: 'downloadStamp1',
    group: 'System',
    name: 'Last download stamp 1',
    offset: 0x15,
    type: TYPES.unixTime,
  },
  {
    key: 'downloadStamp2',
    group: 'System',
    name: 'Last download stamp 2',
    offset: 0x19,
    type: TYPES.unixTime,
  },
  // Relay strike times (seconds). Confirmed by setting distinct values: relay 0 lives at 0x11 (after talk
  // time 0x10), relays 1 and 2 at 0x04/0x05.
  ...(
    [
      [0, 0x11],
      [1, 0x04],
      [2, 0x05],
    ] as const
  ).map(([relay, offset]) => ({
    key: `relay${relay}Time`,
    group: 'Relays',
    name: `Relay ${relay} strike time (seconds)`,
    offset,
    type: TYPES.byte,
    editable: true,
  })),
  ...[0, 1, 2].flatMap((relay) =>
    TONES.map(([name, suffix], i) => ({
      key: `relay${relay}${suffix}`,
      group: 'Relays',
      name: `Relay ${relay} tone open: ${name}`,
      offset: (TONE_OFFSETS[relay] ?? 0) + i,
      type: TYPES.tone,
      editable: true,
    })),
  ),
  // Postal switch and rotary dial 9: which relays they activate, a bitmask byte each (bit r = relay r), confirmed
  // by one-change diffs of DoorKing32's output (BAK\ACCT0001_tracker5/6). Same 8-bit layout as elevatorMask.
  {
    key: 'relayPostalSwitch',
    group: 'Relays',
    name: 'Postal switch activates relays',
    offset: 0x41,
    type: TYPES.elevatorMask,
    editable: true,
  },
  {
    key: 'relayRotaryDial9',
    group: 'Relays',
    name: 'Rotary dial 9 activates relays',
    offset: 0x42,
    type: TYPES.elevatorMask,
    editable: true,
  },
  // Entry code ranges, one per relay, 4 bytes apart: relay 0 at 0xac, relay 1 at 0xb0, relay 2 at 0xb4 (From, then
  // To, 2-byte BCD each; confirmed by one-change diffs, BAK\ACCT0001_tracker7/8).
  ...(
    [
      [0, 0xac],
      [1, 0xb0],
      [2, 0xb4],
    ] as const
  ).flatMap(([relay, base]) =>
    ['From', 'To'].map((end, i) => ({
      key: `relay${relay}EntryCodeRange${end}`,
      group: 'Relays',
      name: `Relay ${relay} entry code range: ${end.toLowerCase()}`,
      offset: base + i * 2,
      type: TYPES.code4,
      editable: true,
    })),
  ),
  ...DISPLAY_LINE_NAMES.map((name, i) => ({
    key: `displayLine${i + 1}`,
    group: 'Display (8 line)',
    name,
    offset: DISPLAY_LINES_OFFSET + i * 20,
    type: TYPES.text(20),
    editable: true,
  })),
  // Single-line mode: System Message (48-byte slot, 27 chars max, space-padded to 48 bytes because the gate
  // scrolls it as a marquee) and System Instruction (52 bytes).
  {
    key: 'systemMessage',
    group: 'Display (single line)',
    name: 'System message',
    offset: 0x114,
    type: TYPES.text(48, 27),
    editable: true,
  },
  {
    key: 'systemInstruction',
    group: 'Display (single line)',
    name: 'System instruction',
    offset: 0x145,
    type: TYPES.text(52),
    editable: true,
  },
  ...Array.from({ length: HOLIDAY_ROWS }, (_, i) => ({
    key: `holiday${i + 1}`,
    group: 'Holidays',
    name: `Holiday row ${i + 1}`,
    offset: HOLIDAY_OFFSET + i * 2,
    type: TYPES.holiday,
    editable: true,
  })),
  // "Holidays for Security Levels": TZ4 of every security level becomes the Holiday time zone. Right after the 32
  // holiday rows; 0x00 = on, 0xFF = off (confirmed by a one-change diff, BAK\ACCT0001_hol1).
  {
    key: 'holidaysForSecurity',
    group: 'Holidays',
    name: 'Holidays for Security Levels',
    offset: 0xa03,
    type: TYPES.onoff,
    editable: true,
  },
  {
    key: 'facilityEnabled',
    group: 'Facility Codes',
    name: 'Facility codes enabled',
    offset: 0x32,
    type: TYPES.onoff,
    editable: true,
  },
  ...Array.from({ length: 10 }, (_, i) => ({
    key: `facilityCode${i + 1}`,
    group: 'Facility Codes',
    name: `Facility code ${i + 1}`,
    offset: 0x1e + i * 2,
    type: TYPES.facility,
    editable: true,
  })),
  // Hold-open: 8 rows (1-7 + Holiday), 5 bytes each at 0x6f — begin (2), end (2), day bitmap (1).
  ...(
    [
      ['1', 0],
      ['2', 1],
      ['3', 2],
      ['4', 3],
      ['5', 4],
      ['6', 5],
      ['7', 6],
      ['Hol', 7],
    ] as [string, number][]
  ).flatMap(([label, i]) => [
    {
      key: `holdOpen${label}Begin`,
      group: 'Hold Open',
      name: `Row ${label} begin`,
      offset: 0x6f + i * 5,
      type: TYPES.holdTime,
      editable: true,
    },
    {
      key: `holdOpen${label}End`,
      group: 'Hold Open',
      name: `Row ${label} end`,
      offset: 0x6f + i * 5 + 2,
      type: TYPES.holdTime,
      editable: true,
    },
    {
      key: `holdOpen${label}Days`,
      group: 'Hold Open',
      name: `Row ${label} days`,
      offset: 0x6f + i * 5 + 4,
      type: TYPES.dayMask,
      editable: true,
    },
  ]),
  // Hold-open relays: one byte per relay 0-18 at 0x5c, bit i = row i (bit 7 = Holiday). Same 8-bit layout
  // as elevatorMask: value is an 8-char "0"/"1" string, rows 1-7 then Hol.
  ...Array.from({ length: 19 }, (_, relay) => ({
    key: `holdOpenRelay${relay}`,
    group: 'Hold Open',
    name: `Relay ${relay} hold-open rows`,
    offset: 0x5c + relay,
    type: TYPES.elevatorMask,
    editable: true,
  })),
  // Elevator Reference table (ER1-ER8, the resident's "Elevator reference"): elevators a visitor may use (bitmap at
  // 0xc6) and how long the floor button stays active (seconds at 0x97). Keys keep their original elevatorN names.
  ...Array.from({ length: 8 }, (_, i) => [
    {
      key: `elevator${i + 1}Elevators`,
      group: 'Elevator',
      name: `ER${i + 1} elevators`,
      offset: 0xc6 + i,
      type: TYPES.elevatorMask,
      editable: true,
    },
    {
      key: `elevator${i + 1}Time`,
      group: 'Elevator',
      name: `ER${i + 1} floor button time (s)`,
      offset: 0x97 + i,
      type: TYPES.elevatorSeconds,
      editable: true,
    },
  ]).flat(),
  // Relay / Elevator table: which elevators (bit e-1 = elevator e) each relay 0-18 controls. Relay 0 at 0xf7, relays
  // 1-18 at 0x230 + relay (0x230 itself is not part of it). Confirmed for relays 0, 2 and 5 by one-change diffs
  // (BAK\ACCT0001_elev1-3); the other relays follow the spacing.
  ...Array.from({ length: 19 }, (_, relay) => ({
    key: `relay${relay}Elevators`,
    group: 'Relay Elevator',
    name: `Relay ${relay} elevators`,
    offset: relay === 0 ? 0xf7 : 0x230 + relay,
    type: TYPES.elevatorMask,
    editable: true,
  })),
  // Security levels: 116 records (levels 2-30, TZ1-4) of 16 bytes at 0x243 — begin (2), end (2), days (1), relays (3), floors (8).
  ...Array.from({ length: 116 }, (_, i) => {
    const level = 2 + (i >> 2);
    const tz = (i & 3) + 1;
    const offset = 0x243 + i * 16;
    const k = `sec${level}tz${tz}`;
    return [
      {
        key: `${k}Begin`,
        group: 'Security',
        name: `L${level} TZ${tz} begin`,
        offset: offset,
        type: TYPES.holdTime,
        editable: true,
      },
      {
        key: `${k}End`,
        group: 'Security',
        name: `L${level} TZ${tz} end`,
        offset: offset + 2,
        type: TYPES.holdTime,
        editable: true,
      },
      {
        key: `${k}Days`,
        group: 'Security',
        name: `L${level} TZ${tz} days`,
        offset: offset + 4,
        type: TYPES.dayMask,
        editable: true,
      },
      {
        key: `${k}Relays`,
        group: 'Security',
        name: `L${level} TZ${tz} relays`,
        offset: offset + 5,
        type: TYPES.relayMask,
        editable: true,
      },
      {
        key: `${k}Floors`,
        group: 'Security',
        name: `L${level} TZ${tz} floors`,
        offset: offset + 8,
        type: TYPES.floorMask,
        editable: true,
      },
    ];
  }).flat(),
  // Anti-Pass Back (block 20), confirmed by diffing DoorKing32's output one change at a time.
  {
    key: 'apbMode',
    group: 'Anti-Pass Back',
    name: 'True Anti Passback',
    offset: 0xa04,
    type: TYPES.choice(['Off', 'Passive', 'Active', 'Trap']),
    editable: true,
  },
  {
    key: 'apbRelaysIn',
    group: 'Anti-Pass Back',
    name: 'Relays In',
    offset: 0xa05,
    type: TYPES.relayList,
    editable: true,
  },
  {
    key: 'apbRelaysOut',
    group: 'Anti-Pass Back',
    name: 'Relays Out',
    offset: 0xa0f,
    type: TYPES.relayList,
    editable: true,
  },
  {
    key: 'apbCounterEvery',
    group: 'Anti-Pass Back',
    name: 'Record Facility Counter Every',
    offset: 0xa19,
    type: TYPES.choice(['Off', '15 Mins', '30 Mins', 'Hour']),
    editable: true,
  },
  {
    key: 'apbCounterReset',
    group: 'Anti-Pass Back',
    name: 'Reset Facility Counter to',
    offset: 0xa29,
    type: TYPES.code16,
    editable: true,
  },
  {
    key: 'apbResyncAll',
    group: 'Anti-Pass Back',
    name: 'Re-Sync All Devices',
    offset: 0xa2b,
    type: TYPES.onoff,
    editable: true,
  },
  {
    key: 'apbResyncList',
    group: 'Anti-Pass Back',
    name: 'Re-Sync List',
    offset: 0xa2c,
    type: TYPES.resyncList,
    editable: true,
  },
  {
    key: 'apbScheduleEnabled',
    group: 'Anti-Pass Back',
    name: 'Enable Scheduled Re-Sync All',
    offset: 0xa37,
    type: TYPES.onoff,
    editable: true,
  },
  {
    key: 'apbScheduleDays',
    group: 'Anti-Pass Back',
    name: 'Scheduled Re-Sync All days',
    offset: 0xa38,
    type: TYPES.dayList,
    editable: true,
  },
  {
    key: 'apbScheduleTime',
    group: 'Anti-Pass Back',
    name: 'Scheduled Re-Sync All time',
    offset: 0xa3f,
    type: TYPES.holdTime,
    editable: true,
  },
];
const BY_KEY = new Map(FIELDS.map((field) => [field.key, field]));
/**
 * Fields the board files are built from: every setting with an encoder except the master code (kept out of the
 * values tables; see gate-state.ts). Users may change only the editable ones.
 */
export const WRITTEN_FIELDS = FIELDS.filter((field) => field.type.encode && !field.secret);
const MIN_SIZE = Math.max(...FIELDS.map((field) => field.offset + field.type.size));

function checkSize(buf: Buffer): void {
  if (buf.length < MIN_SIZE)
    throw new Error(`names.bin is too short (${buf.length} bytes) to contain the settings`);
}

/**
 * names.bin -> list of settings with their current values.
 *
 * @param buf - Binary board file buffer.
 * @returns `GateSetting[]` result.
 */
export function decodeGateSettings(buf: Buffer): GateSetting[] {
  checkSize(buf);
  return FIELDS.map((field) => {
    const [requires] = settingRequires(field.key, field.group);
    return {
      key: field.key,
      group: field.group,
      name: field.name,
      offset: field.offset,
      size: field.type.size,
      value: field.type.decode(buf.subarray(field.offset, field.offset + field.type.size)),
      editable: Boolean(field.editable),
      secret: Boolean(field.secret),
      note: field.note || null,
      maxLength: field.type.maxLength ?? null,
      kind: field.type.kind,
      ...(field.type.min !== undefined && { min: field.type.min }),
      ...(field.type.max !== undefined && { max: field.type.max }),
      ...(field.type.options && { options: field.type.options }),
      ...(requires && { requires }),
    };
  });
}

// DoorKing32 also writes Relay 1's entry code range "to" at 0x013-0x014 (write-only mirror, FUN_004aad40/FUN_004b0020).
export const RELAY1_RANGE_TO = 'relay1EntryCodeRangeTo';
export { RELAY1_RANGE_TO_MIRROR };

/**
 * Sets Relay 1's entry-code range "to" mirror (`0x013`-`0x014`) relative to `base`: when the range
 * bytes in `names` match `base`, keep `base`'s mirror bytes verbatim; otherwise derive them from
 * `names`'s range bytes.
 */
export function syncRelay1RangeToMirror(names: Buffer, base: Buffer): void {
  const field = BY_KEY.get(RELAY1_RANGE_TO);
  if (!field) return;
  const end = field.offset + field.type.size;
  if (
    names.length < end ||
    base.length < end ||
    names.length < RELAY1_RANGE_TO_MIRROR + 2 ||
    base.length < RELAY1_RANGE_TO_MIRROR + 2
  ) {
    return;
  }
  const stored = names.subarray(field.offset, end);
  if (stored.equals(base.subarray(field.offset, end))) {
    base.copy(names, RELAY1_RANGE_TO_MIRROR, RELAY1_RANGE_TO_MIRROR, RELAY1_RANGE_TO_MIRROR + 2);
  } else {
    stored.copy(names, RELAY1_RANGE_TO_MIRROR);
  }
}

const UNUSED_MASK_FIELDS = FIELDS.filter((field) => field.type.unusedAs !== undefined);
export const UNUSED_MASK_KEYS: ReadonlySet<string> = new Set(
  UNUSED_MASK_FIELDS.map((field) => field.key),
);

/**
 * Where `base` holds an all-`0xFF` mask filler and `names` still decodes to `unusedAs`,
 * restores the base `0xFF` bytes so untouched unused security masks stay verbatim.
 */
export function keepUnusedMasks(names: Buffer, base: Buffer): void {
  for (const field of UNUSED_MASK_FIELDS) {
    const end = field.offset + field.type.size;
    if (names.length < end || base.length < end) continue;
    const orig = base.subarray(field.offset, end);
    if (
      allFF(orig) &&
      field.type.decode(names.subarray(field.offset, end)) === field.type.unusedAs
    ) {
      orig.copy(names, field.offset);
    }
  }
}

/**
 * Entry code ranges after an edit. A relay whose range the edit changed must have both ends blank, or from <= to and
 * no overlap (ends included) with another relay's valid range. Ranges the edit left alone are not checked, so a
 * half-set or overlapping range already on the board does not block other edits.
 *
 * @param buf - names.bin with the edit applied.
 * @param changedKeys - Keys of the settings the edit changed.
 * @throws HTTP 400 error when a changed range is invalid.
 */
function checkEntryCodeRanges(buf: Buffer, changedKeys: Set<string>): void {
  const isCode = (value: string) => /^\d{4}$/.test(value);
  const ranges = [0, 1, 2].map((relay) => {
    const [from = '', to = ''] = ['From', 'To'].map((end) => {
      const field = BY_KEY.get(`relay${relay}EntryCodeRange${end}`);
      return field
        ? field.type.decode(buf.subarray(field.offset, field.offset + field.type.size))
        : '';
    });
    return { relay, from, to, valid: isCode(from) && isCode(to) && Number(from) <= Number(to) };
  });
  for (const range of ranges) {
    const { relay, from, to } = range;
    if (
      !changedKeys.has(`relay${relay}EntryCodeRangeFrom`) &&
      !changedKeys.has(`relay${relay}EntryCodeRangeTo`)
    )
      continue;
    if (from === '' && to === '') continue;
    const name = `Relay ${relay} entry code range`;
    if (!isCode(from) || !isCode(to))
      throw httpError(`${name}: set both from and to, or clear both`);
    if (Number(from) > Number(to)) throw httpError(`${name}: from (${from}) is after to (${to})`);
    const peer = ranges.find(
      (other) =>
        other !== range &&
        other.valid &&
        Number(from) <= Number(other.to) &&
        Number(other.from) <= Number(to),
    );
    if (peer)
      throw httpError(
        `${name} ${from}-${to} overlaps relay ${peer.relay}'s range ${peer.from}-${peer.to}`,
      );
  }
}

/**
 * Returns a copy of names.bin with the changed settings written in place, the list of changed bytes and a
 * names.map (one byte per 128-byte block, 1 = block changed). All other bytes stay as pulled from the gate.
 *
 * @param buf - Binary board file buffer.
 * @param changes - Map of setting keys to new values.
 * @param [opts] - Options object.
 * @param [opts.restore] - The values are ones the server writes itself for Tracker (the strike time it sets to 0 or
 *   puts back), not a user's edit: the rules for an edit (`checkEdit`, entry code ranges) are not applied, only what
 *   encode accepts.
 * @returns Operation result.
 * @throws HTTP 400 error on invalid input or conflict.
 */
export function applyGateSettings(
  buf: Buffer,
  changes: Record<string, unknown> | null | undefined,
  { restore = false }: { restore?: boolean } = {},
) {
  checkSize(buf);
  const out = Buffer.from(buf);
  const changed: { key: string; name: string; from: string; to: string }[] = [];
  for (const [key, raw] of Object.entries(changes || {})) {
    const field = BY_KEY.get(key);
    if (!field) throw httpError(`Unknown setting ${key}`);
    if (!field.editable) throw httpError(`${field.name} is read-only`);
    if (raw !== null && raw !== undefined && typeof raw !== 'string' && typeof raw !== 'number') {
      throw httpError(`${field.name}: expected a string or number`);
    }
    const value = String(raw ?? '');
    const stored = buf.subarray(field.offset, field.offset + field.type.size);
    const from = field.type.decode(stored);
    if (!restore && value === from) continue;
    let bytes: Buffer;
    const encode = field.type.encode;
    if (!encode) throw httpError(`${field.name} is read-only`);
    try {
      let encoded: Buffer | null = null;
      try {
        encoded = encode(value);
      } catch {
        /* reported below, after the edit rule */
      }
      // A value sent back as stored is not an edit, so a byte above an edit limit survives a save of other fields.
      if (!restore && !encoded?.equals(stored)) {
        field.type.checkEdit?.(value);
        if (rawValue(value, field.type.size)) {
          throw new Error('raw byte value can only be kept as stored');
        }
      }
      bytes = encoded ?? encode(value);
    } catch (err) {
      throw httpError(`${field.name}: ${(err as Error).message}`);
    }
    bytes.copy(out, field.offset);
    if (bytes.equals(stored)) continue;
    changed.push({ key, name: field.name, from, to: value });
  }
  if (changed.some((change) => change.key === RELAY1_RANGE_TO)) {
    syncRelay1RangeToMirror(out, buf);
  }
  if (!restore) checkEntryCodeRanges(out, new Set(changed.map((change) => change.key)));
  const bytes: { offset: number; from: number; to: number }[] = [];
  for (let i = 0; i < out.length; i++)
    if (out[i] !== buf[i]) bytes.push({ offset: i, from: buf[i] ?? 0, to: out[i] ?? 0 });
  const map = Buffer.alloc(Math.ceil(out.length / BLOCK_SIZE));
  for (const b of bytes) map[Math.floor(b.offset / BLOCK_SIZE)] = 1;
  return { buffer: out, changed, bytes, map };
}

export { FIELDS as GATE_SETTING_FIELDS };
