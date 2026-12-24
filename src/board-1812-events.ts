/**
 * @module src/board-1812-events
 *
 * DoorKing 1812 `RCV_OUT.BIN` transaction ring-buffer parser (6,528 B = 102 x 64 B:
 * 5-B header + 500 x 13-B raw binary records) and 60-code event decoder.
 *
 * Event strings extracted verbatim from `api/research/DKS1812.exe.txt`
 * `.data:0x006051c9`, stride `0x47` (71 B), dispatch at `.text:0048ef9b..0048efcf`:
 *   +0x00..+0x0E (15 B): eventType (Expr3)
 *   +0x0F..+0x36 (40 B): name      (Expr5)
 *   +0x37..+0x45 (15 B): access    (Expr6, loaded via `.data:0x00605200` at `.text:0048f753`)
 *   +0x46         (1 B): next index byte
 * Valid ranges: `0x00..0x34` (53 codes) and `0x64..0x6A` (7 codes); all others -> "Undefined Event!".
 */
import { formatDeviceNumber1812, readUint24LE, SERIES1812_MAX_RELAYS } from './board-1812.ts';
import { hasValidDate, type RcvEvent, type RcvRecord, type RelayLabels } from './board-files.ts';
import { pad2 } from './shared.ts';

export const RCV_1812_HEADER_SIZE = 5;
export const RCV_1812_RECORD_SIZE = 13; // BITMAP-1812.md §5: offset = ptr * 0xd + 5
export const RCV_1812_RING_RECORDS = 500;
export const RCV_1812_MAX_INDEX = RCV_1812_RING_RECORDS - 1;
export const RCV_1812_FILE_SIZE = 6528; // 102 x 64-byte wire blocks
export const RCV_1812_DEDUP_BYTES = 11; // +0x00..+0x0A meaningful; +0x0B..+0x0C padding
export const RCV_1812_DEDUP_HEX_LEN = RCV_1812_DEDUP_BYTES * 2;

const hex2 = (value: number): string => (value & 0xff).toString(16).padStart(2, '0');
const readRawUint24LE = (buf: Buffer, offset: number): number =>
  readUint24LE(buf, offset) ?? 0xffffff;

export interface EventDef1812 {
  readonly eventType: string;
  readonly name: string;
  readonly access: string;
}

// Verbatim from DKS1812.exe.txt .data:0x006051c9..0x00606f75 (stride 0x47, 60 codes).
export const EVENT_TABLE_1812: Readonly<Record<number, EventDef1812>> = Object.freeze({
  0x00: { eventType: 'Network', name: 'Unsuccessful', access: '' },
  0x01: { eventType: 'Network', name: '', access: 'Release' },
  0x02: { eventType: 'Network', name: '', access: 'Hold' },
  0x03: { eventType: 'Network', name: 'Receive Transactions Failed', access: '' },
  0x04: { eventType: 'Network', name: 'Receive Data Failed', access: '' },
  0x05: { eventType: 'Network', name: 'Send Data Failed', access: '' },
  0x06: { eventType: 'Network', name: 'Receive Transactions', access: '' },
  0x07: { eventType: 'Network', name: 'Receive Data', access: '' },
  0x08: { eventType: 'Network', name: 'Send Data', access: '' },
  0x09: { eventType: 'Modem', name: 'Unsuccessful', access: '' },
  0x0a: { eventType: 'Modem', name: 'Receive Transactions Failed', access: '' },
  0x0b: { eventType: 'Modem', name: 'Receive Data Failed', access: '' },
  0x0c: { eventType: 'Modem', name: 'Send Data Failed', access: '' },
  0x0d: { eventType: 'Modem', name: 'Receive Transactions', access: '' },
  0x0e: { eventType: 'Modem', name: 'Receive Data', access: '' },
  0x0f: { eventType: 'Modem', name: 'Send Data', access: '' },
  0x10: { eventType: 'Relay Schedule', name: '', access: 'Release' },
  0x11: { eventType: 'Relay Schedule', name: '', access: 'Hold' },
  0x12: { eventType: 'System', name: '', access: 'Hour Release' },
  0x13: { eventType: 'System', name: '', access: 'Hang Up' },
  0x14: { eventType: 'System', name: '', access: 'Lock Out' },
  0x15: { eventType: 'Tone Open', name: '', access: 'Hold 1 Hour' },
  0x16: { eventType: 'Tone Open', name: '', access: 'Release' },
  0x17: { eventType: 'Tone Open', name: '', access: 'Hold' },
  0x18: { eventType: 'Tone Open', name: '', access: 'Admit' },
  0x19: { eventType: 'Free Exit', name: '', access: '' },
  0x1a: { eventType: 'Card', name: '', access: 'Deny' },
  0x1b: { eventType: 'Card', name: '', access: 'Admit' },
  0x1c: { eventType: 'Card', name: '', access: 'Hold' },
  0x1d: { eventType: 'Card', name: '', access: 'Release' },
  0x1e: { eventType: 'Access Code', name: '', access: 'Deny' },
  0x1f: { eventType: 'Access Code', name: '', access: 'Admit' },
  0x20: { eventType: 'Access Code', name: '', access: 'Hold' },
  0x21: { eventType: 'Access Code', name: '', access: 'Release' },
  0x22: { eventType: 'Transmitter', name: '', access: 'Deny' },
  0x23: { eventType: 'Transmitter', name: '', access: 'Admit' },
  0x24: { eventType: 'Transmitter', name: '', access: 'Hold' },
  0x25: { eventType: 'Transmitter', name: '', access: 'Release' },
  0x26: { eventType: 'Directory', name: '', access: 'Admit' },
  0x27: { eventType: 'Directory', name: '', access: 'Deny' },
  0x28: { eventType: 'Push Call', name: '', access: 'Admit' },
  0x29: { eventType: 'Push Call', name: '', access: 'Deny' },
  0x2a: { eventType: 'Push Call', name: '', access: 'Hold 1 Hour' },
  0x2b: { eventType: 'Push Call', name: '', access: 'Release' },
  0x2c: { eventType: 'Push Call', name: '', access: 'Hold' },
  0x2d: { eventType: 'Push Call ', name: '', access: 'Do Not disturb' },
  0x2e: { eventType: 'Call Forward', name: '', access: 'Admit' },
  0x2f: { eventType: 'Call Forward', name: '', access: 'Deny' },
  0x30: { eventType: 'Call Forward', name: '', access: 'Hold 1 Hour' },
  0x31: { eventType: 'Call Forward', name: '', access: 'Release' },
  0x32: { eventType: 'Call Forward', name: '', access: 'Hold' },
  0x33: { eventType: 'RS485', name: 'Additional Relay', access: 'On Line' },
  0x34: { eventType: 'RS485', name: 'Additional Relay', access: 'Off Line' },
  0x64: { eventType: 'Ethernet', name: 'Cable Unplugged', access: '' },
  0x65: { eventType: 'Ethernet', name: 'Cable Plugged In', access: '' },
  0x66: { eventType: 'LAN Down', name: 'Gateway IP bad or router down', access: '' },
  0x67: { eventType: 'LAN Up', name: '', access: '' },
  0x68: { eventType: 'DNS Unresolved', name: 'DNS IP or SMTP server name bad', access: '' },
  0x69: { eventType: 'DNS Resolved', name: 'OK', access: '' },
  0x6a: { eventType: 'Email Queue', name: 'Full', access: '' },
});

export const hasValidDate1812 = hasValidDate;

// Returns true when all 13 bytes are 0xFF (unwritten slot in initialized RCV_OUT.BIN).
function isEmptyRecord(buf: Buffer, offset: number): boolean {
  for (let i = 0; i < RCV_1812_RECORD_SIZE; i++) {
    if (buf[offset + i] !== 0xff) return false;
  }
  return true;
}

// Normalizes a 13-byte record hex string to lowercase with padding bytes +0x0B..+0x0C zeroed.
export function normalizeRaw1812(raw: Buffer | string): string {
  const hex = (
    Buffer.isBuffer(raw) ? raw.subarray(0, RCV_1812_RECORD_SIZE).toString('hex') : raw
  ).toLowerCase();
  if (hex.length < RCV_1812_DEDUP_HEX_LEN) return hex;
  return `${hex.slice(0, RCV_1812_DEDUP_HEX_LEN)}0000`;
}

// Returns the 11-byte (22 lowercase hex char) overlap dedup key, excluding padding +0x0B..+0x0C.
export function dedupKey1812(raw: string): string {
  return raw.slice(0, RCV_1812_DEDUP_HEX_LEN).toLowerCase();
}

// True when the record's EmailSent bit (byte[3] & 0x80) is set.
export function isEmailSent1812(transaction: { raw: string } | Buffer): boolean {
  const buf = Buffer.isBuffer(transaction) ? transaction : Buffer.from(transaction.raw, 'hex');
  return buf.length > 3 && ((buf[3] ?? 0) & 0x80) !== 0;
}

// Maps an event code to its canonical lookup number (2-digit DirCode for 0x26/0x27, 5-digit padded Access Code for 0x1E..0x21).
function eventCodeValue(eventCode: number, dirCode: number, device: number): string | null {
  if (eventCode === 0x26 || eventCode === 0x27)
    return dirCode >= 1 && dirCode <= 50 ? pad2(dirCode) : String(dirCode);
  if (eventCode >= 0x1e && eventCode <= 0x21) return formatDeviceNumber1812('access_code', device);
  if (eventCode > 0x19 && eventCode < 0x26) return String(device);
  return null;
}

// Mirrors DKS1812.exe.txt .text:0048f78e..0048f7fc relay-display condition.
function shouldShowRelays(eventCode: number, mask: number): boolean {
  if (eventCode === 0x33 || eventCode === 0x34) return true;
  if (mask === 0) return false;
  if (eventCode === 0x01 || eventCode === 0x02) return true;
  if (eventCode <= 0x0f || eventCode >= 0x35) return false;
  return eventCode !== 0x27 && eventCode !== 0x29 && eventCode !== 0x2d && eventCode !== 0x2f;
}

// Parses a single 13-byte raw binary record (at `offset` within `buf`) into RcvRecord.
export function parseRcv1812Record(buf: Buffer, offset = 0, year?: number): RcvRecord {
  const rec = buf.subarray(offset, offset + RCV_1812_RECORD_SIZE);
  const b3 = rec[3] ?? 0;
  const hour = b3 & 0x1f;
  const emailSent = (b3 & 0x80) !== 0;
  const eventCode = rec[9] ?? 0;

  return {
    month: rec[0] ?? 0,
    day: rec[1] ?? 0,
    hour,
    minute: rec[2] ?? 0,
    pm: hour >= 12,
    eventFlags: emailSent ? 1 : 0,
    codeType: eventCode,
    code: eventCodeValue(eventCode, rec[4] ?? 0, readRawUint24LE(rec, 6)),
    raw: normalizeRaw1812(rec),
    ...(year !== undefined && { year }),
  };
}

// Parses a 26-char hex string from `tx_history.raw` into RcvRecord.
export function parseRcv1812Raw(rawHex: string, year?: number): RcvRecord {
  const buf = Buffer.from(rawHex, 'hex');
  if (buf.length < RCV_1812_RECORD_SIZE) {
    throw new Error(
      `1812 transaction record must be ${RCV_1812_RECORD_SIZE} bytes (got ${buf.length})`,
    );
  }
  return parseRcv1812Record(buf, 0, year);
}

// Builds oldest -> newest slot indices for a wrapped or unwrapped circular buffer.
function ringIndices(wrapped: boolean, head: number, available: number): number[] {
  const indices: number[] = [];
  if (wrapped) {
    const start = (head + 1) % available;
    for (let step = 0; step < available; step++) {
      indices.push((start + step) % available);
    }
    return indices;
  }
  const last = Math.min(head, available - 1);
  for (let i = 0; i <= last; i++) {
    indices.push(i);
  }
  return indices;
}

// Orders RCV_OUT.BIN oldest -> newest per BITMAP-1812.md §5 (no 0x99 header special case).
export function orderRcvOut1812(buf: Buffer, pulledAt: Date = new Date()): RcvRecord[] {
  if (buf.length < RCV_1812_HEADER_SIZE) return [];
  if (buf[0] === 0xff) return [];

  const available = Math.min(
    RCV_1812_RING_RECORDS,
    Math.floor((buf.length - RCV_1812_HEADER_SIZE) / RCV_1812_RECORD_SIZE),
  );
  if (available === 0) return [];

  const wrapped = ((buf[0] ?? 0) & 0x01) !== 0;
  let head = buf.readUInt16LE(1);
  const tail = buf.readUInt16LE(3);
  if (tail < head) head = tail;
  head = head === 0 ? RCV_1812_MAX_INDEX : head - 1;
  if (head > RCV_1812_MAX_INDEX) head = RCV_1812_MAX_INDEX;

  const currentYear = pulledAt.getFullYear();
  const currentMonth = pulledAt.getMonth() + 1;
  const out: RcvRecord[] = [];
  for (const idx of ringIndices(wrapped, head, available)) {
    const offset = RCV_1812_HEADER_SIZE + idx * RCV_1812_RECORD_SIZE;
    if (isEmptyRecord(buf, offset)) continue;
    const rec = parseRcv1812Record(buf, offset);
    if (hasValidDate(rec)) {
      rec.year = rec.month > currentMonth ? currentYear - 1 : currentYear;
    }
    out.push(rec);
  }
  return out;
}

// Decodes MSB-first relay bitmask at +0x0A (`0x80 >> i` for relays 0..7).
export function decodeRcv1812RelayNumbers(transaction: { raw: string }): number[] {
  const rec = Buffer.from(transaction.raw, 'hex');
  if (rec.length <= 0x0a) return [];
  const mask = rec[0x0a] ?? 0;
  const relays: number[] = [];
  for (let i = 0; i < SERIES1812_MAX_RELAYS; i++) {
    if ((mask & (0x80 >> i)) !== 0) relays.push(i);
  }
  return relays;
}

// Decodes a 13-byte 1812 transaction record into the shared RcvEvent display shape.
export function decodeRcv1812Event(
  transaction: { raw: string; eventFlags?: number },
  relayLabels?: RelayLabels,
): RcvEvent {
  const rec = Buffer.from(transaction.raw, 'hex');
  const emailSent =
    transaction.eventFlags !== undefined
      ? transaction.eventFlags === 1
      : rec.length > 3 && ((rec[3] ?? 0) & 0x80) !== 0;
  if (rec.length < RCV_1812_DEDUP_BYTES) {
    return {
      eventType: 'Undefined Event!',
      number: null,
      name: '',
      access: '',
      relay: '',
      apb: '',
      lookup: null,
      emailSent,
    };
  }
  const eventCode = rec[9];
  if (eventCode === undefined) {
    return {
      eventType: 'Undefined Event!',
      number: null,
      name: '',
      access: '',
      relay: '',
      apb: '',
      lookup: null,
      emailSent,
    };
  }
  const def = EVENT_TABLE_1812[eventCode];
  if (!def) {
    return {
      eventType: 'Undefined Event!',
      number: null,
      name: '',
      access: '',
      relay: '',
      apb: '',
      lookup: null,
      emailSent,
    };
  }
  const relay = shouldShowRelays(eventCode, rec[0x0a] ?? 0)
    ? decodeRcv1812RelayNumbers(transaction)
        .map((r) => relayLabels?.[String(r)] || `Relay ${r}`)
        .join(', ')
    : '';

  if (eventCode === 0x26 || eventCode === 0x27) {
    const number = eventCodeValue(eventCode, rec[4] ?? 0, 0);
    return {
      eventType: def.eventType,
      number,
      name: def.name,
      access: def.access,
      relay,
      apb: '',
      lookup: 'directory',
      emailSent,
    };
  }
  if (eventCode > 0x19 && eventCode < 0x26) {
    const lookup = eventCode >= 0x1e && eventCode <= 0x21 ? 'entryCode' : 'card';
    const number = eventCodeValue(eventCode, 0, readRawUint24LE(rec, 6));
    return {
      eventType: def.eventType,
      number,
      name: def.name,
      access: def.access,
      relay,
      apb: '',
      lookup,
      emailSent,
    };
  }
  return {
    eventType: def.eventType,
    number: null,
    name: def.name,
    access: def.access,
    relay,
    apb: '',
    lookup: null,
    emailSent,
  };
}

// Builds the lowercase SQL LIKE prefix matching bytes [month, day, minute] of raw hex.
export function minuteRawPrefix1812({
  month,
  day,
  minute,
}: {
  month: number;
  day: number;
  minute: number;
}): string {
  return `${hex2(month)}${hex2(day)}${hex2(minute)}`;
}

// Returns the 24-hour hour (0..23) or null when out of range.
export function hour241812(record: Pick<RcvRecord, 'hour' | 'pm'>): number | null {
  return Number.isInteger(record.hour) && record.hour >= 0 && record.hour <= 23
    ? record.hour
    : null;
}

// Returns the local timestamp in milliseconds for a 24-hour 1812 RcvRecord (`year` must be set).
export function recordTime1812(record: RcvRecord): number {
  return new Date(
    record.year as number,
    record.month - 1,
    record.day,
    record.hour,
    record.minute,
  ).getTime();
}

// Formats a 1812 transaction time as 24-hour `HH:MM`.
export function formatTime1812(record: Pick<RcvRecord, 'hour' | 'minute'>): string {
  return `${pad2(record.hour)}:${pad2(record.minute)}`;
}

// SOAP ReceiveTransactionData count marker for 1812 full ring pulls ("500"), or null when empty.
export function buildTxMarker1812(buf: Buffer): string | null {
  if (buf.length < RCV_1812_HEADER_SIZE || buf[0] === 0xff) return null;
  return String(RCV_1812_RING_RECORDS);
}
