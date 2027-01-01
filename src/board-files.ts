/**
 * @module src/board-files
 *
 * Board memory images exchanged with DKS Cloud (names.bin, phone.bin, cards.bin, rcv_out.bin)
 * and their .MAP change flags (one byte per 128-byte block, 1 = block changed).
 */
import { httpError } from './errors.ts';
import type { AreaCodeMode, ResidentRow } from './types.ts';

interface NamesLayout {
  areaCodeMode: AreaCodeMode;
  areaCodeOffset: number;
  areaCodeSlots: number;
  directoryOffset: number;
}
interface PhoneFields {
  areaCodeIndex: number | null;
  phone: string | null;
}
interface PhoneEntry {
  recordOffset: number;
  directoryCode: string | null;
  areaCodeIndex: number | null;
  phone: string | null;
  entryCode: string | null;
  securityLevel: number;
  elevatorRef: number;
  floor: number | null;
}
export interface ResidentsData {
  rows: ResidentRow[];
  unassignedCards: string[];
}
interface CardEntry {
  cardNumber: string;
  directoryCode: string | null;
  massEnable?: boolean;
  securityLevel?: number;
}
interface DirectoryEntry {
  entryOffset: number;
  directoryCode: string;
  name: string;
  flag: number;
  vendor: boolean;
  hidden: boolean;
}
export interface RcvRecord {
  month: number;
  day: number;
  hour: number;
  minute: number;
  pm: boolean;
  eventFlags: number;
  codeType: number;
  code: string | null;
  raw: string;
  year?: number;
}
export interface RcvEvent {
  eventType: string;
  number: string | null;
  name: string;
  access: string;
  relay: string;
  apb: string;
  lookup: 'directory' | 'entryCode' | 'card' | null;
  alarm?: boolean;
  emailSent?: boolean;
}
export type RelayLabels = Partial<Record<string, string>>; // prefs.relayLabels, keyed '0'-'18' by relay number

/** Record sizes and fixed offsets of the board files, used by every module that reads or writes them. */
export const BLOCK_SIZE = 128; // a .map file has one byte per block of this size
export const NAMES_ENTRY_SIZE = 20; // one directory entry in names.bin
export const PHONE_RECORD_SIZE = 10; // one phone.bin record
export const CARD_RECORD_SIZE = 4; // one cards.bin record
export { MAX_CARD_NUMBER, MIN_CARD_NUMBER } from '@rouing/doorking-protocol/board-1812';
export const MASS_ENABLE = 0xab; // cards.bin byte 2 of a Mass-Enable record; byte 3 = its security level
export const NAMES_MIDDLE_POINTER_OFFSET = 0xf8; // 3-byte big-endian offset of the middle shown entry (DoorKing32.exe.c:119433)
/**
 * names.bin layout depends on the gate's "Area codes" setting and (in 10-AC mode) transport (DoorKing32.exe.c):
 *   255 (FUN_004b2af0): area-code table at 0xA41 (255 entries), directory at 0xF80, always 64,000 B on every transport.
 *   10 non-IP (FUN_004ac9f0): area-code table at 0x44 (10 entries), directory at 0xC00, 63,104 B (0x380 bytes shorter).
 *   10 over IP (FUN_004ac9f0): area-code table at 0x44 (10 entries), directory at 0xF80, 64,000 B (handled by namesLayout).
 * The middle-entry pointer (0xF8) always counts as if the directory started at 0xF80.
 */
export const NAMES_LAYOUTS: Record<255 | 10, NamesLayout> = {
  255: { areaCodeMode: 255, areaCodeOffset: 0xa41, areaCodeSlots: 255, directoryOffset: 0xf80 },
  10: { areaCodeMode: 10, areaCodeOffset: 0x44, areaCodeSlots: 10, directoryOffset: 0xc00 },
};
export const NAMES_10_LENGTH = 63104; // DoorKing32 non-IP names.bin in 10-area-code mode (64000 for IP or 255 mode)

/**
 * "Num of Digits in Dir Code" (1-4, per the DoorKing manual) at names.bin 0x40. The entry's code field (bytes
 * 16-19) holds the code right-justified and space padded ("   5", "  12", " 701", "1701"); phone.bin/cards.bin hold
 * it as F-padded BCD. 1 and 2 digits are not yet checked against DoorKing32 snapshots.
 */
export const NAMES_DIR_DIGITS_OFFSET = 0x40;
/**
 * Names dir digits.
 *
 * @param buf - Binary board file buffer.
 * @returns `number` result.
 */
export const namesDirDigits = (buf: Buffer): number => {
  const digits = buf[NAMES_DIR_DIGITS_OFFSET];
  return digits !== undefined && [1, 2, 3, 4].includes(digits) ? digits : 3;
};

/**
 * Directory code of the entry at o, or null when o is not a directory entry.
 *
 * @param buf - Binary board file buffer.
 * @param offset - Byte offset.
 * @returns `string | null` result.
 */
export function namesEntryCode(buf: Buffer, offset: number): string | null {
  if (offset + NAMES_ENTRY_SIZE > buf.length) return null;
  const match = /^ {0,3}(\d{1,4})$/.exec(buf.toString('latin1', offset + 16, offset + 20));
  return match?.[1] ?? null;
}

/**
 * Is names entry at.
 *
 * @param buf - Binary board file buffer.
 * @param offset - Byte offset.
 * @returns True when the condition holds.
 */
const isNamesEntryAt = (buf: Buffer, offset: number): boolean =>
  namesEntryCode(buf, offset) !== null;

/**
 * Whether a names.bin shows its directory at 0xC00 by itself: no entry at 0xF80, and an entry at 0xC00 or a 63,104-byte
 * image.
 *
 * @param buf - Raw `names.bin` bytes.
 * @returns True when the image places the directory at 0xC00.
 */
function directoryAtC00(buf: Buffer): boolean {
  if (isNamesEntryAt(buf, NAMES_LAYOUTS[255].directoryOffset)) return false;
  return isNamesEntryAt(buf, NAMES_LAYOUTS[10].directoryOffset) || buf.length === NAMES_10_LENGTH;
}

/**
 * The area-code mode a names.bin states by itself, or null when it states none.
 *
 * Note on 10-AC over IP (DoorKing32 FUN_004ac9f0): IP pulls always produce a 64,000-byte names.bin with the directory
 * at 0xF80, even in 10-area-code mode. In 255-AC mode DoorKing32 fills 0x43..0x57 with 0xFF and stores area codes at
 * 0xA41..0xC3E; in 10-AC mode it stores area codes at 0x44..0x57 and leaves 0xA41..0xC3E all 0xFF. So a 63,104-byte
 * image or a directory at 0xC00 states 10, a code in the 255 table states 255, and a code in the 10 table only states
 * 10. A 64,000-byte image with both tables blank states nothing: no byte names the mode.
 *
 * @param names - Raw `names.bin` bytes.
 * @returns The stated mode, or `null`.
 */
export function namesModeEvidence(names: Uint8Array): AreaCodeMode | null {
  const buf = Buffer.from(names.buffer, names.byteOffset, names.byteLength);
  if (directoryAtC00(buf)) return 10;
  const has10AcTable = buf.length >= 0x58 && !allFF(buf.subarray(0x44, 0x58));
  const has255AcTable = buf.length >= 0xc3f && !allFF(buf.subarray(0xa41, 0xc3f));
  if (has255AcTable) return 255;
  return has10AcTable ? 10 : null;
}

const NAMES_10_OVER_IP: NamesLayout = {
  areaCodeMode: 10,
  areaCodeOffset: 0x44,
  areaCodeSlots: 10,
  directoryOffset: 0xf80,
};

/**
 * Layout of a names.bin in the given area-code mode (the mode recorded with the stored copy). In 10 mode the
 * directory is at 0xC00 in a 63,104-byte image; in a longer one at 0xF80 (10 over IP), or at 0xC00 when an entry is
 * there and none at 0xF80. `null` (a copy with no recorded mode, or a file read from disk) detects the mode from the
 * image (namesModeEvidence) and falls back to 255 when it states none.
 *
 * @param buf - Binary board file buffer.
 * @param mode - The copy's area-code mode, or `null` when not recorded.
 * @returns `NamesLayout` result.
 * @throws Error when `mode` is missing (`undefined`).
 */
export function namesLayout(buf: Buffer, mode: AreaCodeMode | null): NamesLayout {
  if (mode === undefined)
    throw new Error('namesLayout needs the area-code mode of the copy (10, 255 or null)');
  if (mode === null) {
    if (namesModeEvidence(buf) !== 10) return NAMES_LAYOUTS[255];
    return directoryAtC00(buf) ? NAMES_LAYOUTS[10] : NAMES_10_OVER_IP;
  }
  if (mode === 255) return NAMES_LAYOUTS[255];
  if (buf.length === NAMES_10_LENGTH) return NAMES_LAYOUTS[10];
  const dirAtC00 =
    !isNamesEntryAt(buf, NAMES_LAYOUTS[255].directoryOffset) &&
    isNamesEntryAt(buf, NAMES_LAYOUTS[10].directoryOffset);
  return dirAtC00 ? NAMES_LAYOUTS[10] : NAMES_10_OVER_IP;
}

/**
 * phone.bin bytes 2-5 (area-code index + 7-digit local number).
 *   255 mode: byte 2 = index (0xFF = none), bytes 3-5 = number as 24-bit big-endian (0xFFFFFF = none); a high nibble
 *     0xA-0xF in byte 3 counts 1-6 leading zeros, the low nibble stays part of the number (DoorKing32 FUN_00559c06).
 *   10 mode: high nibble of byte 2 = index (0xF = none), then the 7 digits as BCD (all 0xF = none).
 *
 * @param rec - `Buffer` value.
 * @param [areaCodeMode] - Area code mode.
 * @returns `PhoneFields` result.
 */
export function readPhoneFields(rec: Buffer, areaCodeMode = 255): PhoneFields {
  if (areaCodeMode === 10) {
    const hex = rec.subarray(2, 6).toString('hex');
    const lead = hex[0] ?? 'f';
    return {
      areaCodeIndex: lead === 'f' ? null : parseInt(lead, 16),
      phone: /^f+$/.test(hex.slice(1)) ? null : hex.slice(1),
    };
  }
  const areaByte = rec[2];
  return {
    areaCodeIndex: areaByte === undefined || areaByte === 0xff ? null : areaByte,
    phone: allFF(rec.subarray(3, 6)) ? null : localNumber255(rec),
  };
}

// 255-mode local number: leading zeros from byte 3's high nibble, then the value as written (no other padding).
function localNumber255(rec: Buffer): string {
  const b3 = rec[3] ?? 0;
  const hi = b3 >> 4;
  const leadingZeros = hi >= 0xa ? hi - 9 : 0;
  const b0 = leadingZeros > 0 ? b3 & 0x0f : b3;
  return '0'.repeat(leadingZeros) + String((b0 << 16) | ((rec[4] ?? 0) << 8) | (rec[5] ?? 0));
}

/**
 * Writes bytes 2-5 of the phone record at offset o. phone = up to 7 digits or null.
 *
 * @param buf - Binary board file buffer.
 * @param offset - Byte offset.
 * @param options - Options object.
 * @param options.areaCodeIndex - Area code index.
 * @param options.phone - Gate system phone number (digits or formatted).
 * @param [areaCodeMode] - Area code mode.
 * @throws Error when validation or the underlying operation fails.
 */
export function writePhoneFields(
  buf: Buffer,
  offset: number,
  { areaCodeIndex, phone }: { areaCodeIndex?: number | null; phone?: string | number | null },
  areaCodeMode = 255,
): void {
  if (areaCodeMode === 10) {
    if (
      areaCodeIndex !== null &&
      areaCodeIndex !== undefined &&
      !(areaCodeIndex >= 0 && areaCodeIndex <= 14)
    )
      throw new Error(`Area-code index ${areaCodeIndex} does not fit 10-area-code mode`);
    let digits = 'fffffff';
    if (phone !== null && phone !== undefined && String(phone) !== '') {
      const raw = String(phone).trim();
      if (/^[0-9a-f]{7}$/i.test(raw)) {
        digits = raw.toLowerCase();
      } else if (/^\d+$/.test(raw)) {
        if (raw.length > 7) throw new Error(`Phone number ${raw} is longer than 7 digits`);
        digits = raw.padStart(7, '0');
      } else {
        throw new Error(`Phone number ${raw} must contain digits only`);
      }
    }
    const hex =
      (areaCodeIndex === null || areaCodeIndex === undefined ? 'f' : areaCodeIndex.toString(16)) +
      digits;
    Buffer.from(hex, 'hex').copy(buf, offset + 2);
    return;
  }
  buf[offset + 2] = areaCodeIndex === null || areaCodeIndex === undefined ? 0xff : areaCodeIndex;
  const typed = phone === null || phone === undefined ? '' : String(phone).trim();
  if (!typed) {
    buf.fill(0xff, offset + 3, offset + 6);
    return;
  }
  if (!/^\d+$/.test(typed))
    throw httpError(`Phone number ${typed} must contain digits only`, 409, 'PHONE_INVALID');
  let leadingZeros = 0;
  while (leadingZeros < typed.length - 1 && leadingZeros < 6 && typed[leadingZeros] === '0')
    leadingZeros++;
  const value = Number(typed);
  // Byte 3 high nibble 0xA-0xF encodes 1-6 leading zeros, capping zero-free values at 0x9FFFFF.
  const max = leadingZeros === 6 ? 0x0ffffe : leadingZeros > 0 ? 0x0fffff : 0x9fffff;
  if (value > max) throw new Error(`Phone number ${typed} does not fit 255-area-code mode`);
  buf[offset + 3] = ((value >> 16) & 0xff) | (leadingZeros > 0 ? (leadingZeros + 9) << 4 : 0);
  buf[offset + 4] = (value >> 8) & 0xff;
  buf[offset + 5] = value & 0xff;
}
/**
 * Packed decimal digits; 0xF nibbles are padding.
 *
 * @param bytes - `Iterable<number>` value.
 * @returns `string | null` result.
 */
export function bcd(bytes: Iterable<number>): string | null {
  let out = '';
  for (const byte of bytes) {
    for (const nibble of [byte >> 4, byte & 0x0f]) {
      if (nibble > 9 && nibble !== 0x0f) return null;
      if (nibble <= 9) out += nibble;
    }
  }
  return out;
}

/**
 * All ff.
 *
 * @param bytes - `Uint8Array` value.
 * @returns True when the condition holds.
 */
export const allFF = (bytes: Uint8Array): boolean => bytes.every((byte) => byte === 0xff);

/** Visits each occupied 10-byte phone.bin record (skipping 0xFFFF directory-code slots). Return `false` to stop early. */
export function forEachPhoneRecord(
  buf: Buffer,
  fn: (rec: Buffer, offset: number) => boolean | void,
): void {
  for (let offset = 0; offset + PHONE_RECORD_SIZE <= buf.length; offset += PHONE_RECORD_SIZE) {
    const rec = buf.subarray(offset, offset + PHONE_RECORD_SIZE);
    if (allFF(rec.subarray(0, 2))) continue;
    if (fn(rec, offset) === false) return;
  }
}

/** Visits each occupied 4-byte cards.bin record (skipping all-0xFF slots). Return `false` to stop early. */
export function forEachCardRecord(
  buf: Buffer,
  fn: (rec: Buffer, offset: number) => boolean | void,
): void {
  for (let offset = 0; offset + CARD_RECORD_SIZE <= buf.length; offset += CARD_RECORD_SIZE) {
    const rec = buf.subarray(offset, offset + CARD_RECORD_SIZE);
    if (allFF(rec)) continue;
    if (fn(rec, offset) === false) return;
  }
}

/**
 * phone.bin: 10 bytes per directory code. Bytes 2-5 depend on the area-code mode (see readPhoneFields).
 * Byte 8 is packed: bits 0-4 = security level (0-30), bits 5-7 = elevator reference index
 * (stored 0-7, shown +1 so 0 -> "1"); 0xFF = no MemPLUS (above any valid value), shown as 0 and 0. Byte 9 = floor number (0xFF = unset). Both confirmed by
 * isolated before/after gate pulls (hide lives in names.bin, not here).
 *
 * @param buf - Binary board file buffer.
 * @param [areaCodeMode] - Area code mode.
 * @returns `PhoneEntry[]` result.
 */
export function parsePhoneBin(buf: Buffer, areaCodeMode = 255): PhoneEntry[] {
  const entries: PhoneEntry[] = [];
  forEachPhoneRecord(buf, (rec, offset) => {
    const { areaCodeIndex, phone } = readPhoneFields(rec, areaCodeMode);
    entries.push({
      recordOffset: offset,
      directoryCode: bcd(rec.subarray(0, 2)),
      areaCodeIndex,
      phone: phone && (phone.length === 7 ? `${phone.slice(0, 3)}-${phone.slice(3)}` : phone),
      entryCode: allFF(rec.subarray(6, 8)) ? null : bcd(rec.subarray(6, 8)),
      securityLevel: rec[8] === undefined || rec[8] === 0xff ? 0 : rec[8] & 0x1f,
      elevatorRef: rec[8] === undefined || rec[8] === 0xff ? 0 : (rec[8] >> 5) + 1,
      floor: rec[9] === undefined || rec[9] === 0xff ? null : rec[9],
    });
  });
  return entries;
}

/**
 * cards.bin: 4 bytes per card: card number (16-bit big-endian), directory code (BCD, F-padded). A Mass-Enable record
 * has 0xAB in byte 2 and its security level in byte 3 (directoryCode null).
 *
 * @param buf - Binary board file buffer.
 * @returns `CardEntry[]` result.
 */
export function parseCardsBin(buf: Buffer): CardEntry[] {
  const cards: CardEntry[] = [];
  forEachCardRecord(buf, (rec) => {
    cards.push({
      cardNumber: String(rec.readUInt16BE(0)).padStart(5, '0'),
      directoryCode: bcd(rec.subarray(2, 4)),
      ...(rec[2] === MASS_ENABLE && { massEnable: true, securityLevel: rec[3] }),
    });
  });
  return cards;
}

/**
 * names.bin: area code table and the A-Z directory (see NAMES_LAYOUTS; settings are decoded by gate-settings.ts).
 * Area code table: 2-byte BCD entries (F-padded), indexed by phone.bin's area code index.
 * Directory entry (20 bytes): name (15, space padded), flag byte, directory code (bytes 16-19, see namesEntryCode).
 *
 * @param buf - Binary board file buffer.
 * @param mode - The copy's area-code mode (see namesLayout).
 * @returns Operation result.
 */
export function parseNamesBin(buf: Buffer, mode: AreaCodeMode | null) {
  const layout = namesLayout(buf, mode);
  const areaCodes: (string | null)[] = [];
  for (let i = 0; i < layout.areaCodeSlots; i++) {
    const offset = layout.areaCodeOffset + i * 2;
    if (offset + 2 > buf.length) break;
    const rec = buf.subarray(offset, offset + 2);
    areaCodes.push(allFF(rec) ? null : bcd(rec));
  }
  while (areaCodes.length && areaCodes[areaCodes.length - 1] === null) areaCodes.pop();
  const directory: DirectoryEntry[] = [];
  for (
    let offset = layout.directoryOffset;
    offset + NAMES_ENTRY_SIZE <= buf.length;
    offset += NAMES_ENTRY_SIZE
  ) {
    const code = namesEntryCode(buf, offset);
    if (!code) break;
    const flag = buf[offset + 15];
    const flagByte = flag ?? 0;
    directory.push({
      entryOffset: offset,
      directoryCode: code,
      name: buf.toString('latin1', offset, offset + 15).trimEnd(),
      flag: flagByte,
      /** flag byte 15 bitfield: bit 0 = vendor, bit 5 = shown in directory (clear = hidden). */
      vendor: Boolean(flagByte & 0x01),
      hidden: !(flagByte & 0x20),
    });
  }
  return {
    areaCodeMode: layout.areaCodeMode,
    dirDigits: namesDirDigits(buf),
    areaCodes,
    directory,
  };
}

/**
 * rcv_out.bin: raw 10-byte transaction records read from the board.
 * Hour byte: bits 7-6 = event flags, bit 5 = PM, bits 4-0 = BCD hour (1-12).
 * Code type 0x01 = keypad code (BCD), 0x02 = card number (16-bit big-endian).
 *
 * @param buf - Binary board file buffer.
 * @returns `RcvRecord[]` result.
 */
export function parseRcvOut(buf: Buffer): RcvRecord[] {
  const records: RcvRecord[] = [];
  for (let offset = 0; offset + PHONE_RECORD_SIZE <= buf.length; offset += PHONE_RECORD_SIZE) {
    const rec = buf.subarray(offset, offset + PHONE_RECORD_SIZE);
    const codeType = rec[4];
    const codeBytes = rec.subarray(5, 7);
    let code: string | null = null;
    if (!allFF(codeBytes)) {
      code =
        codeType === 0x02 ? String(codeBytes.readUInt16BE(0)).padStart(5, '0') : bcd(codeBytes);
    }
    const b2 = rec[2] ?? 0;
    records.push({
      month: Number(bcd([rec[0] ?? 0])),
      day: Number(bcd([rec[1] ?? 0])),
      hour: Number(bcd([b2 & 0x1f])),
      minute: Number(bcd([rec[3] ?? 0])),
      pm: Boolean(b2 & 0x20),
      eventFlags: b2 >> 6,
      codeType: codeType ?? 0,
      code,
      raw: rec.toString('hex'),
    });
  }
  return records;
}

/** A transaction record's local timestamp in milliseconds (`record.year` must be set). */
export function recordTime(record: RcvRecord): number {
  const hour24 = (record.hour % 12) + (record.pm ? 12 : 0);
  return new Date(
    record.year as number,
    record.month - 1,
    record.day,
    hour24,
    record.minute,
  ).getTime();
}

/** Event types from DoorKing32's transaction decoder (byte 4 of each rcv_out.bin record). */
const SYSTEM_EVENTS: Record<number, string> = {
  5: 'H/U',
  6: 'Admit',
  7: 'Hold',
  8: 'Rels',
  9: '1 Hour',
  10: 'Hr Rel',
};
const LINK_EVENTS: Record<number, [string, string]> = {
  0x0d: ['Modem-to-Modem', 'Download Data'],
  0x0e: ['Modem-to-Modem', 'Upload Data'],
  0x0f: ['Modem-to-Modem', 'Upload Transaction'],
  0x10: ['Modem-to-Modem', 'Unsuccessful'],
  0x11: ['Modem-to-Modem', 'Download Changes Only Data'],
  0x12: ['Modem-to-Modem', 'Download Data Failed'],
  0x13: ['Modem-to-Modem', 'Upload Data Failed'],
  0x14: ['Modem-to-Modem', 'Upload Transactions Failed'],
  0x15: ['Modem-to-Modem', 'Download Chgs Only Failed'],
  0x16: ['RS232', 'Download Data'],
  0x17: ['RS232', 'Upload Data'],
  0x18: ['RS232', 'Upload Trans'],
  0x19: ['RS232', 'Download Data - Failed'],
  0x1a: ['RS232', 'Upload Data - Failed'],
  0x1b: ['RS232', 'Upload Trans - Failed'],
  0x1c: ['RS232', 'Unsuccessful'],
  0x1d: ['RS232', 'Database is Up To Date'],
  0x1e: ['Modem', 'Database is Up To Date'],
};
const APB_RESYNC = [
  'Re-Sync All Manually',
  'Re-Sync All By Download',
  'Re-Sync One Manually',
  'Re-Sync List By Download',
  'Scheduled Re-Sync All',
];
const APB_COUNTER = [
  'Set Facility Counter Manually',
  'Set Facility Counter By Download',
  'Users In Facility',
  'Dec Facility Counter Past Zero',
];
/**
 * Gate operator / 1601 / Tracker status events: cards.bin-type (0x02) records numbered 0xFF80-0xFFFF, with the text
 * DoorKing32 shows (.data:00667e60; the other 93 numbers have no text). alarm: the ones it flags as alarms.
 */
export const BOARD_STATUS_EVENTS: Readonly<Record<number, { text: string; alarm: boolean }>> =
  Object.freeze(
    Object.fromEntries(
      (
        [
          [0xff80, 'Gate Close Edge Activated'],
          [0xff81, 'Gate Shut Down', true],
          [0xff82, 'Gate Reset Pushed'],
          [0xffa0, 'Gate Shut Down', true],
          [0xffa1, 'Gate Reset Pushed'],
          [0xffa2, 'Gate Beam on 5 Minutes'],
          [0xffa3, 'Gate Max Run Timer Expired'],
          [0xffe0, 'Gate Operated 100 Times'],
          [0xffe1, 'Gate Forced', true],
          [0xffe2, 'Gate Obstruction', true],
          [0xffe3, 'Gate Power On'],
          [0xffe4, 'Gate Key 1 on 5 Minutes'],
          [0xffe5, 'Gate Key 2 on 5 Minutes'],
          [0xffe6, 'Gate Reverse on 5 Minutes'],
          [0xffe7, 'Gate 14ft on 5 Minutes'],
          [0xffe8, 'Gate Input on 5 Minutes Released'],
          [0xffe9, 'Gate Stop on 5 Minutes'],
          [0xffea, 'Gate Reverse Loop on 5 Minutes'],
          [0xffeb, 'Gate Exit Loop on 5 Minutes'],
          [0xffec, '1601 Up on 5 Minutes'],
          [0xffed, '1601 Down on 5 Minutes'],
          [0xffee, '1601 Up Loop on 5 Minutes'],
          [0xffef, '1601 Down Loop on 5 Minutes'],
          [0xfff0, '1601 Power On'],
          [0xfff1, '1601 Input on 5 Minutes Released'],
          [0xfff2, 'Pedestrian Gate Stuck Open', true],
          [0xfff3, 'Pedestrian Gate Closed'],
          [0xfff4, '1601 Obstruction', true],
          [0xfff5, 'Gate Open on 5 Minutes'],
          [0xfff6, 'Gate Close on 5 Minutes'],
          [0xfff7, 'Gate 1 Power Off'],
          [0xfff8, '1601 Power Off'],
          [0xfffb, 'Gate Open Beam on 5 Minutes'],
          [0xfffc, 'Gate Close Beam on 5 Minutes'],
          [0xfffd, 'Gate Open Edge Activated'],
        ] as [number, string, boolean?][]
      ).map(([code, text, alarm]) => [code, { text, alarm: Boolean(alarm) }]),
    ),
  );
const BOARD_STATUS_MIN = 0xff80;

// The name of relay n (0-18): its label, else "Relay n".
const relayName = (relayLabels: RelayLabels | undefined, relay: number): string =>
  relayLabels?.[String(relay)] || `Relay ${relay}`;

/**
 * Byte 7 as relay names: 0x12 = relay 0, 0x00 = relay 1, 0x01 = relay 2, 0x02-0x11 = Tracker boards 1-16 (relays 3-18),
 * 0xFC-0xFF = combinations of relays 0-2; '' for anything else.
 *
 * @param flags - Byte 7.
 * @param [relayLabels] - The gate's relay labels.
 * @returns `string` result.
 */
function relayText(flags: number, relayLabels?: RelayLabels): string {
  if (flags === 0x12) return relayName(relayLabels, 0);
  if (flags <= 0x11) return relayName(relayLabels, flags + 1);
  const combos: Record<number, number[]> = {
    0xfc: [0, 1],
    0xfd: [0, 2],
    0xfe: [1, 2],
    0xff: [0, 1, 2],
  };
  return (combos[flags] || []).map((relay) => relayName(relayLabels, relay)).join(', ');
}

/**
 * Decodes one parsed rcv_out.bin record into the columns of DoorKing32's transaction view.
 * Byte 2 bit 6 = admit (else deny); byte 7 = relay (see relayText). lookup = 'directory' | 'entryCode' | 'card' when
 * the number names a resident. A card-type record numbered 0xFF80-0xFFFF is a board status event ('Board Status',
 * no lookup; alarm set for the alarm ones).
 *
 * @param transaction - Transaction record or row.
 * @param [relayLabels] - The gate's relay labels (prefs.relayLabels).
 * @returns `RcvEvent` result.
 */
export function decodeRcvEvent(transaction: { raw: string }, relayLabels?: RelayLabels): RcvEvent {
  const rec = Buffer.from(transaction.raw, 'hex');
  if (rec.length < 8) {
    return {
      eventType: '',
      number: '',
      name: '',
      access: '',
      relay: '',
      apb: '',
      lookup: null,
    };
  }
  const type = rec[4] ?? 0;
  const isApb = type >= 0x22 && type <= 0x25;
  const event: RcvEvent = {
    eventType: '',
    number: '',
    name: '',
    access: '',
    relay: '',
    apb: '',
    lookup: null,
  };

  event.access = !((rec[2] ?? 0) & 0x40) ? 'Deny' : isApb ? 'Open' : 'Admit';
  if (!(type === 5 || (type > 0x0c && !isApb))) event.relay = relayText(rec[7] ?? 0, relayLabels);

  return Object.assign(event, eventDetails(rec, event.access));
}

/**
 * Decodes the numeric relay index(es) (0-18) triggered by one parsed rcv_out.bin record, or `[]` when no relay fired.
 * Byte 7: 0x12 = relay 0, 0x00 = relay 1, 0x01 = relay 2, 0x02-0x11 = Tracker relays 3-18, 0xFC-0xFF = combos.
 *
 * @param transaction - Transaction record containing hex `raw` bytes.
 * @returns Sorted numeric relay indices (0-18).
 */
export function decodeRcvRelayNumbers(transaction: { raw: string }): number[] {
  const rec = Buffer.from(transaction.raw, 'hex');
  if (rec.length < 8) return [];
  const type = rec[4] ?? 0;
  const isApb = type >= 0x22 && type <= 0x25;
  const access = !((rec[2] ?? 0) & 0x40) ? 'Deny' : isApb ? 'Open' : 'Admit';
  if (type === 5 || (type > 0x0c && !isApb)) return [];
  if ((type === 0 || type === 1) && access === 'Deny') return [];
  if (type === 2 && rec.readUInt16BE(5) >= BOARD_STATUS_MIN) return [];
  if (!(
    type === 0 ||
    type === 1 ||
    type === 2 ||
    type === 4 ||
    SYSTEM_EVENTS[type] ||
    type === 0x0b ||
    type === 0x0c ||
    isApb
  ))
    return [];
  const flags = rec[7] ?? 0;
  if (flags === 0x12) return [0];
  if (flags >= 0 && flags <= 0x11) return [flags + 1];
  if (flags === 0xfc) return [0, 1];
  if (flags === 0xfd) return [0, 2];
  if (flags === 0xfe) return [1, 2];
  if (flags === 0xff) return [0, 1, 2];
  return [];
}

/**
 * The columns that depend on the record type (byte 4); access: the column as decoded from byte 2.
 *
 * @param rec - `Buffer` value.
 * @param access - The column as decoded from byte 2.
 * @returns `Partial<RcvEvent>` result.
 */
function eventDetails(rec: Buffer, access: string): Partial<RcvEvent> {
  const type = rec[4] ?? 0;
  const sub = rec[7] ?? 0;
  const card = String(rec.readUInt16BE(5)).padStart(5, '0');
  if (type === 0 || type === 1) {
    return {
      eventType: type === 0 ? 'Directory' : 'Entry Code',
      number: bcd(rec.subarray(5, 7)),
      lookup: type === 0 ? 'directory' : 'entryCode',
      ...(access === 'Deny' && { relay: '' }),
    };
  }
  if (type === 2) {
    const status = rec.readUInt16BE(5);
    if (status >= BOARD_STATUS_MIN) {
      const known = BOARD_STATUS_EVENTS[status];
      return {
        eventType: 'Board Status',
        number: card,
        access: '',
        relay: '',
        lookup: null,
        name: known ? known.text : `Board status 0x${status.toString(16).toUpperCase()}`,
        ...(known?.alarm && { alarm: true }),
      };
    }
    return { eventType: 'Cards', number: card, lookup: 'card' };
  }
  if (type === 4) return { eventType: 'Open Request' };
  const sysAccess = SYSTEM_EVENTS[type];
  if (sysAccess) return { eventType: 'System', access: sysAccess };
  if (type === 0x0b || type === 0x0c)
    return {
      eventType: type === 0x0b ? 'Hold Begin' : 'Hold End',
      access: type === 0x0b ? 'Hold' : 'Rels',
    };
  const link = LINK_EVENTS[type];
  if (link) return { eventType: link[0], name: link[1], access: '' };
  if (type === 0x20) {
    return {
      eventType: 'APB Re-Sync',
      name: APB_RESYNC[sub] || '',
      access: '',
      relay: '',
      ...((sub === 2 || sub === 3) && { number: card }),
    };
  }
  if (type === 0x21)
    return {
      eventType: 'APB Counter',
      name: APB_COUNTER[sub] || '',
      number: card,
      access: '',
      relay: '',
    };
  if (type >= 0x22 && type <= 0x25) {
    return {
      eventType: type <= 0x23 ? 'APB Okay' : 'APB Violation',
      apb: type % 2 === 0 ? 'IN' : 'OUT',
      number: card,
      lookup: 'card',
    };
  }
  return { eventType: `Type 0x${type.toString(16).padStart(2, '0')}`, access: '', relay: '' };
}

/**
 * A transaction record with a real month and day (the board leaves some blank or garbled).
 *
 * @param record - Parsed binary record.
 * @returns True when the condition holds.
 */
export const hasValidDate = (record: { month: number; day: number }): boolean =>
  record.month >= 1 && record.month <= 12 && record.day >= 1 && record.day <= 31;

const CLOCK_AHEAD_MS = 2 * 86400000; // how far ahead of the server's clock the gate's may be (orderRcvOut)

// TMP.BIN framing: whole records plus a 6-byte trailer starting with the 99 99 magic.
export const hasRingTrailer = (buf: Buffer): boolean =>
  buf.length >= 6 &&
  buf.length % 10 === 6 &&
  buf[buf.length - 6] === 0x99 &&
  buf[buf.length - 5] === 0x99;

// Ring records oldest -> newest from the trailer's wrap flag and next write index (unchanged when the index is bad).
function ringOrder(records: RcvRecord[], trailer: Buffer): RcvRecord[] {
  const next = (trailer.readUIntBE(3, 3) - 0xa0000) / 10;
  if (!Number.isInteger(next) || next < 0 || next > records.length) return records;
  return trailer[2] === 0x99
    ? [...records.slice(next), ...records.slice(0, next)]
    : records.slice(0, next);
}

/**
 * rcv_out.bin from TMP.BIN is a 10,000-record ring buffer followed by a 6-byte trailer: bytes 0-1 = 99 99 (magic),
 * byte 2 = 0x99 when the buffer has wrapped (0x55 = not yet), bytes 3-5 = next write address (0xA0000 + index * 10).
 * An incremental pull (N x 10 bytes, no trailer) is already in board order. Returns records oldest -> newest with a
 * year inferred backwards from pulledAt (the board stores no year); an empty buffer gives [].
 *
 * @param buf - Binary board file buffer.
 * @param [pulledAt] - Timestamp of the last pull, or `null`.
 * @returns `RcvRecord[]` result.
 */
export function orderRcvOut(buf: Buffer, pulledAt: Date = new Date()): RcvRecord[] {
  if (!buf.length) return [];
  const records = parseRcvOut(buf);
  const ordered = hasRingTrailer(buf)
    ? ringOrder(records, buf.subarray(buf.length - 6))
    : records.filter((record) => !/^f+$/.test(record.raw));
  /**
   * Walking back from the newest, a record dated after the newer one belongs to the year before. A gate clock may run
   * up to CLOCK_AHEAD_MS ahead of the server's (so the newest records may even be in the next year), and records with
   * no valid date are skipped (they get the year of the record after them).
   *
   * @param year - `number` value.
   * @param record - Parsed binary record.
   * @returns Computed result.
   */
  const dayOf = (year: number, record: RcvRecord) => Date.UTC(year, record.month - 1, record.day);
  let year = pulledAt.getFullYear();
  let newer = Date.UTC(year, pulledAt.getMonth(), pulledAt.getDate()) + CLOCK_AHEAD_MS;
  const newest = ordered.findLastIndex(hasValidDate);
  const newestRec = newest >= 0 ? ordered[newest] : undefined;
  if (newestRec && dayOf(year + 1, newestRec) <= newer) year++;
  for (let i = ordered.length - 1; i >= 0; i--) {
    const rec = ordered[i];
    if (!rec) continue;
    if (hasValidDate(rec)) {
      if (dayOf(year, rec) > newer) year--;
      newer = dayOf(year, rec);
    }
    ordered[i] = { ...rec, year };
  }
  return ordered;
}

/**
 * .MAP: indexes of 128-byte blocks flagged as changed.
 *
 * @param buf - Binary board file buffer.
 * @returns `{ blocks: number; changedBlocks: number[]; blockSize: number }` result.
 */
export function parseMap(buf: Buffer): {
  blocks: number;
  changedBlocks: number[];
  blockSize: number;
} {
  const changedBlocks: number[] = [];
  buf.forEach((changed, i) => changed && changedBlocks.push(i));
  return { blocks: buf.length, changedBlocks, blockSize: BLOCK_SIZE };
}

/**
 * DKS Cloud transfers files as hex text (two digits per byte). Blank text or "None" is an empty file (an incremental
 * rcv_out.bin with no new events). Anything else is a message, not a file (for example "Session not found"), and is
 * refused with its start.
 *
 * @param text - Input text string.
 * @returns `Buffer` result.
 * @throws Error when validation or the underlying operation fails.
 */
export function decodeFileText(text: string | null | undefined): Buffer {
  const hex = (text ?? '').trim();
  if (!hex || /^none$/i.test(hex)) return Buffer.alloc(0);
  if (hex.length % 2 === 0 && /^[0-9a-f]*$/i.test(hex)) return Buffer.from(hex, 'hex');
  throw new Error(`DKS Cloud sent something other than a file: ${hex.slice(0, 80)}`);
}

/**
 * Hex text for SendResidentData (DoorKing32 writes two hex digits per byte).
 *
 * @param buf - Binary board file buffer.
 * @returns `string` result.
 */
export const encodeFileText = (buf: Uint8Array): string =>
  Buffer.from(buf).toString('hex').toUpperCase();

/**
 * FULLHTTP.BIN: the whole Series 30 board image DKS Data over IP and DKS VoIP Voice + Data transfer as one names.bin
 * (DoorKing32.exe.c:119223, 238285): names.bin (always 64,000 B, dir @ 0xF80), an unused 0x1380 0xFF gap, phone.bin, cards.bin.
 */
export const FULLHTTP_SIZE = 0x20000;
export const FULLHTTP_NAMES_LEN = 64000;
export const FULLHTTP_GAP_LEN = 0x1380;
export const FULLHTTP_PHONE_LEN = 0x7580;
export const FULLHTTP_CARDS_LEN = 0x7d00;
const FULLHTTP_PHONE_START = FULLHTTP_NAMES_LEN + FULLHTTP_GAP_LEN;
const FULLHTTP_CARDS_START = FULLHTTP_PHONE_START + FULLHTTP_PHONE_LEN;

/**
 * The 0xFF bytes a 63,104-byte (10-area-code, non-IP) names.bin lacks against the 64,000-byte wire shape that the
 * direct links and FULLHTTP.BIN always carry: [0xC00, 0xF80), where the directory starts in the shorter image.
 */
export const NAMES_PAD_OFFSET = 0xc00; // NAMES_LAYOUTS[10].directoryOffset
export const NAMES_PAD_LENGTH = 0x380; // FULLHTTP_NAMES_LEN - NAMES_10_LENGTH

/**
 * A names.bin in the 64,000-byte wire shape: a 63,104-byte image gets 0x380 bytes of 0xFF inserted at 0xC00, a
 * 64,000-byte one is copied.
 *
 * @param names - Raw `names.bin` bytes (63,104 or 64,000).
 * @returns A new 64,000-byte buffer.
 * @throws Error on any other length.
 */
export function namesToWire(names: Uint8Array): Buffer {
  if (names.length === FULLHTTP_NAMES_LEN) return Buffer.from(names);
  if (names.length !== NAMES_10_LENGTH) {
    throw new Error(
      `names.bin must be ${NAMES_10_LENGTH} or ${FULLHTTP_NAMES_LEN} bytes (got ${names.length})`,
    );
  }
  return Buffer.concat([
    names.subarray(0, NAMES_PAD_OFFSET),
    Buffer.alloc(NAMES_PAD_LENGTH, 0xff),
    names.subarray(NAMES_PAD_OFFSET),
  ]);
}

/**
 * A 64,000-byte wire names.bin in the stored length: 64,000 copies it; 63,104 removes [0xC00, 0xF80) when that range
 * is all 0xFF, and otherwise returns the 64,000-byte copy unchanged (data there is never dropped).
 *
 * @param wire - A 64,000-byte `names.bin`.
 * @param storedLength - The length to store it in.
 * @returns A new buffer.
 * @throws Error when `wire` is not 64,000 bytes.
 */
export function namesFromWire(wire: Uint8Array, storedLength: 63104 | 64000): Buffer {
  if (wire.length !== FULLHTTP_NAMES_LEN)
    throw new Error(`names.bin must be ${FULLHTTP_NAMES_LEN} bytes (got ${wire.length})`);
  if (
    storedLength !== NAMES_10_LENGTH ||
    !allFF(wire.subarray(NAMES_PAD_OFFSET, NAMES_PAD_OFFSET + NAMES_PAD_LENGTH))
  )
    return Buffer.from(wire);
  return Buffer.concat([
    wire.subarray(0, NAMES_PAD_OFFSET),
    wire.subarray(NAMES_PAD_OFFSET + NAMES_PAD_LENGTH),
  ]);
}

/** Download stamps 1 and 2 in a names.bin header (u32 little-endian Unix seconds each), and the end of stamp 2. */
export const STAMP1_OFFSET = 0x15;
export const STAMP2_OFFSET = 0x19;
export const STAMPS_END = STAMP2_OFFSET + 4;

/**
 * The two download stamps of a names.bin header (u32 little-endian Unix seconds at 0x15 and 0x19), which the board
 * rewrites on every download.
 *
 * @param names - Raw `names.bin` bytes.
 * @returns `{ stamp1, stamp2 }`.
 */
export function readDownloadStamps(names: Uint8Array): { stamp1: number; stamp2: number } {
  if (names.byteLength < STAMPS_END) {
    throw new Error(
      `names.bin is too short for download stamps (${names.byteLength} < ${STAMPS_END})`,
    );
  }
  const buf = Buffer.from(names.buffer, names.byteOffset, names.byteLength);
  return { stamp1: buf.readUInt32LE(STAMP1_OFFSET), stamp2: buf.readUInt32LE(STAMP2_OFFSET) };
}

/**
 * Whether a pair of download stamps is that of a board never programmed (both 0 or both 0xFFFFFFFF).
 *
 * @param stamp1 - Download stamp 1.
 * @param stamp2 - Download stamp 2.
 * @returns True for a blank pair.
 */
export const isBlankStampPair = (stamp1: number, stamp2: number): boolean =>
  (stamp1 === 0 && stamp2 === 0) || (stamp1 === 0xffffffff && stamp2 === 0xffffffff);

/**
 * Splits a FULLHTTP.BIN board image into names.bin, phone.bin and cards.bin (the gap is dropped).
 *
 * @param buf - The 131,072-byte image.
 * @returns The three resident files (copies).
 * @throws Error when the image is not 131,072 bytes.
 */
export function unpackFullHttpBin(buf: Buffer): {
  'names.bin': Buffer;
  'phone.bin': Buffer;
  'cards.bin': Buffer;
} {
  if (buf.length !== FULLHTTP_SIZE) {
    throw new Error(`FULLHTTP.BIN must be ${FULLHTTP_SIZE} bytes (got ${buf.length})`);
  }
  const gap = buf.subarray(FULLHTTP_NAMES_LEN, FULLHTTP_PHONE_START);
  if (!allFF(gap)) {
    const at = FULLHTTP_NAMES_LEN + gap.findIndex((byte) => byte !== 0xff);
    throw new Error(
      `FULLHTTP.BIN gap contains non-0xFF data at 0x${at.toString(16)}; refusing to drop it`,
    );
  }
  return {
    'names.bin': Buffer.from(buf.subarray(0, FULLHTTP_NAMES_LEN)),
    'phone.bin': Buffer.from(buf.subarray(FULLHTTP_PHONE_START, FULLHTTP_CARDS_START)),
    'cards.bin': Buffer.from(buf.subarray(FULLHTTP_CARDS_START, FULLHTTP_SIZE)),
  };
}

/**
 * Joins names.bin, phone.bin and cards.bin into one FULLHTTP.BIN board image (the gap filled with 0xFF). A 63,104-byte
 * names.bin goes in its wire shape (namesToWire).
 *
 * @param files - The three resident files.
 * @returns The 131,072-byte image.
 * @throws Error when a file has the wrong size.
 */
export function packFullHttpBin(files: {
  'names.bin': Uint8Array;
  'phone.bin': Uint8Array;
  'cards.bin': Uint8Array;
}): Buffer {
  const names =
    files['names.bin']?.length === NAMES_10_LENGTH
      ? namesToWire(files['names.bin'])
      : files['names.bin'];
  const parts = { ...files, 'names.bin': names };
  for (const [name, length] of [
    ['names.bin', FULLHTTP_NAMES_LEN],
    ['phone.bin', FULLHTTP_PHONE_LEN],
    ['cards.bin', FULLHTTP_CARDS_LEN],
  ] as const) {
    const got = parts[name]?.length;
    if (got !== length)
      throw new Error(`FULLHTTP.BIN needs a ${length}-byte ${name} (got ${got ?? 'none'})`);
  }
  return Buffer.concat([
    names,
    Buffer.alloc(FULLHTTP_GAP_LEN, 0xff),
    files['phone.bin'],
    files['cards.bin'],
  ]);
}

/**
 * The two counts DoorKing32 embeds in the send session's UserID as "{residents,vendors}"
 * (DoorKing32 FUN_004f7320 counts resident records with FL 0 and FL 2). Both are directory
 * facts, so we derive them from names.bin instead of reading RESIDENT.DAT:
 *   vendors   = directory entries with the vendor flag bit set (flag & 1), the FL 2 records;
 *   residents = every other occupied directory entry, the FL 0 records.
 * Confirmed against the sample data: flag&1 reproduces the vendor count exactly, and
 * residents + vendors equals the occupied directory size (the binary's memory-fit guard).
 *
 * @param buf - Binary board file buffer.
 * @param mode - The copy's area-code mode (see namesLayout).
 * @returns `[number, number]` result.
 */
export function namesResidentCounts(buf: Buffer, mode: AreaCodeMode | null): [number, number] {
  const { directory } = parseNamesBin(buf, mode);
  const vendors = directory.filter((entry) => (entry.flag & 1) === 1).length;
  return [directory.length - vendors, vendors];
}

/**
 * The same join from buffers ({ names, phone, cards }; any may be missing).
 *
 * @param bufs - Working-copy board buffers (`names`, `phone`, `cards`) and their area-code mode.
 * @returns `ResidentsData` result.
 */
export function residentRows(bufs: {
  names?: Buffer | null;
  phone?: Buffer | null;
  cards?: Buffer | null;
  areaCodeMode: AreaCodeMode | null;
}): ResidentsData {
  const names = bufs.names && { data: bufs.names };
  const phones = bufs.phone && { data: bufs.phone };
  const cards = bufs.cards && { data: bufs.cards };
  const rows = new Map<string, ResidentRow>();
  const row = (code: string): ResidentRow => {
    let existing = rows.get(code);
    if (!existing) {
      existing = {
        directoryCode: code,
        name: '',
        type: 'Resident',
        hidden: false,
        areaCode: '',
        areaCodeIndex: null,
        phone: '',
        entryCode: '',
        securityLevel: '',
        elevatorRef: '',
        floor: '',
        cards: [],
        entryOffset: null,
        recordOffset: null,
      };
      rows.set(code, existing);
    }
    return existing;
  };
  const namesBin = names && parseNamesBin(names.data, bufs.areaCodeMode);
  // A directory entry's flag byte (byte 15): bit 0 = vendor, bit 5 = shown (clear = hidden).
  if (namesBin)
    for (const entry of namesBin.directory)
      Object.assign(row(entry.directoryCode), {
        name: entry.name,
        type: entry.vendor ? 'Vendor' : 'Resident',
        hidden: entry.hidden,
        entryOffset: entry.entryOffset,
      });
  if (phones) {
    for (const record of parsePhoneBin(
      phones.data,
      namesBin ? namesBin.areaCodeMode : (bufs.areaCodeMode ?? 255),
    )) {
      if (record.directoryCode === null) continue; // not decimal: left out (its bytes are kept as they are)
      const areaCode =
        (namesBin && record.areaCodeIndex !== null && namesBin.areaCodes[record.areaCodeIndex]) ||
        '';
      Object.assign(row(record.directoryCode), {
        areaCode,
        areaCodeIndex: record.areaCodeIndex,
        phone: record.phone || '',
        entryCode: record.entryCode || '',
        securityLevel: record.securityLevel,
        elevatorRef: record.elevatorRef,
        floor: record.floor === null || record.floor === undefined ? '' : record.floor,
        recordOffset: record.recordOffset,
      });
    }
  }
  const unassignedCards: string[] = [];
  if (cards) {
    for (const card of parseCardsBin(cards.data)) {
      if (card.massEnable) continue; // enabled by security level, not unassigned
      (card.directoryCode ? row(card.directoryCode).cards : unassignedCards).push(card.cardNumber);
    }
  }
  const list = [...rows.values()].sort((a, b) => a.directoryCode.localeCompare(b.directoryCode));
  return { rows: list, unassignedCards };
}
