/**
 * @module src/residents-1812
 *
 * 100-slot resident and device codec for DoorKing 1812 Access Plus `data1812.bin` images.
 * Slots `0..49` (`0x06C1..0x0F26`) hold directory entries (`'01'..'50'`, `DirCode = slot + 1`),
 * with phone numbers permitted only on `DirCode 24..50` (slots `23..49`).
 * Slots `50..99` (`0x0F27..0x178C`) hold device-only entries (`'dev-51'..'dev-100'`, `DirCode = 0xFF`).
 * Pure buffer functions built directly on `board-1812.ts` primitives.
 */
import {
  DATA1812_FILL_BYTE,
  RESIDENT_DEV_TYPE_OFF,
  RESIDENT_DEVICE_OFF,
  RESIDENT_DIR_CODE_OFF,
  RESIDENT_DIR_SLOTS,
  RESIDENT_NAME_OFF,
  RESIDENT_NAME_SIZE,
  RESIDENT_PHONE_OFF,
  RESIDENT_PHONE_SIZE,
  RESIDENT_SLOT_COUNT,
  RESIDENT_TZ_MORH_OFF,
  assertData1812,
  decodeDevType1812,
  decodeTzMorh1812,
  encodeDevType1812,
  encodeTzMorh1812,
  formatDeviceNumber1812,
  isDevType1812,
  parseDeviceNumber1812,
  readAscii1812,
  readUint24LE,
  scalarInputText1812,
  slotOffset1812,
  writeAscii1812,
  writeUint24LE,
  type DevType1812,
  type RelayMode1812,
} from './board-1812.ts';
import { httpError } from './errors.ts';
import { noteKey } from './notes.ts';
import type { ResidentRow } from './types.ts';

export const PHONE_MIN_DIR_CODE_1812 = 24;
export const PHONE_MIN_SLOT_1812 = PHONE_MIN_DIR_CODE_1812 - 1; // slot index 23 (DirCode 24)

const PHONE_PATTERN_1812 = /^[0-9*#,\-()]*$/;

export interface DirCodeAnomaly1812 {
  slotIndex: number;
  directoryCode: string;
  expectedDirCode: number;
  actualDirCode: number;
  text: string;
}

export interface ResidentRowsResult1812 {
  rows: ResidentRow[];
  anomalies: DirCodeAnomaly1812[];
  baseOk: boolean;
}

export interface ResidentEdit1812 {
  directoryCode?: unknown;
  slotIndex?: unknown;
  deviceOnly?: unknown;
  name?: unknown;
  phone?: unknown;
  entryCode?: unknown;
  devType?: unknown;
  deviceNumber?: unknown;
  cards?: unknown;
  timeZones?: unknown;
  relayMode?: unknown;
}

export interface Duplicate1812 {
  kind: 'directoryCode' | 'device';
  devType?: DevType1812;
  value: string;
  holders: string[];
  text: string;
}

export interface ResidentCounts1812 {
  residentsCount: number;
  cardsCount: number;
}

// Formats a canonical resident/device slot key (`'01'..'50'` for `0..49`, `'dev-51'..'dev-100'` for `50..99`).
export function slotKey1812(slot: number): string {
  if (!Number.isInteger(slot) || slot < 0 || slot >= RESIDENT_SLOT_COUNT) {
    throw httpError(`1812 slot index must be 0..${RESIDENT_SLOT_COUNT - 1} (got ${slot}).`, 400);
  }
  if (slot < RESIDENT_DIR_SLOTS) return String(slot + 1).padStart(2, '0');
  return `dev-${slot + 1}`;
}

// Parses a slot index (`0..99`) or key (`'01'..'50'`, `'1'..'50'`, `'dev-51'..'dev-100'`).
export function parseSlotKey1812(raw: string | number): number {
  if (typeof raw === 'number') {
    if (!Number.isInteger(raw) || raw < 0 || raw >= RESIDENT_SLOT_COUNT) {
      throw httpError(`1812 slot index must be 0..${RESIDENT_SLOT_COUNT - 1} (got ${raw}).`, 400);
    }
    return raw;
  }
  const text = String(raw ?? '')
    .trim()
    .toLowerCase();
  const devMatch = /^dev-(\d{1,3})$/.exec(text);
  if (devMatch) {
    const number = Number(devMatch[1]);
    if (number >= RESIDENT_DIR_SLOTS + 1 && number <= RESIDENT_SLOT_COUNT) return number - 1;
    throw httpError(
      `Device-only slot key must be dev-${RESIDENT_DIR_SLOTS + 1}..dev-${RESIDENT_SLOT_COUNT} (got "${raw}").`,
      400,
    );
  }
  const dirMatch = /^(\d{1,2})$/.exec(text);
  if (dirMatch) {
    const number = Number(dirMatch[1]);
    if (number >= 1 && number <= RESIDENT_DIR_SLOTS) return number - 1;
  }
  throw httpError(`Invalid 1812 directory code "${raw}". Use 01..50 or dev-51..dev-100.`, 400);
}

// Matches `FUN_004a2142` (`004a6083..004a60e0`): empty when `DevType === 0xFF && (DirCode === 0x00 || DirCode === 0xFF)`.
export function isSlotEmpty1812(buf: Buffer, slot: number): boolean {
  const offset = slotOffset1812(slot);
  const devTypeByte = buf[offset + RESIDENT_DEV_TYPE_OFF];
  const dirCodeByte = buf[offset + RESIDENT_DIR_CODE_OFF];
  return (
    devTypeByte === DATA1812_FILL_BYTE &&
    (dirCodeByte === 0x00 || dirCodeByte === DATA1812_FILL_BYTE)
  );
}

function decodeSlotRow(
  buf: Buffer,
  slot: number,
): { row: ResidentRow; anomaly: DirCodeAnomaly1812 | null } {
  const offset = slotOffset1812(slot);
  const deviceOnly = slot >= RESIDENT_DIR_SLOTS;
  const directoryCode = slotKey1812(slot);
  const dirCodeByte = buf[offset + RESIDENT_DIR_CODE_OFF] ?? 0;
  const devType = decodeDevType1812(buf[offset + RESIDENT_DEV_TYPE_OFF] ?? 0xff);
  const rawDevice = devType ? readUint24LE(buf, offset + RESIDENT_DEVICE_OFF) : null;
  const deviceNumber = formatDeviceNumber1812(devType, rawDevice);
  const { timeZones, relayMode } = decodeTzMorh1812(buf[offset + RESIDENT_TZ_MORH_OFF] ?? 0xff);
  const name = readAscii1812(buf, offset + RESIDENT_NAME_OFF, RESIDENT_NAME_SIZE);
  const phone = deviceOnly
    ? ''
    : readAscii1812(buf, offset + RESIDENT_PHONE_OFF, RESIDENT_PHONE_SIZE);

  let anomaly: DirCodeAnomaly1812 | null = null;
  if (!deviceOnly && dirCodeByte !== slot + 1) {
    anomaly = {
      slotIndex: slot,
      directoryCode,
      expectedDirCode: slot + 1,
      actualDirCode: dirCodeByte,
      text: `Slot ${directoryCode} has directory code byte ${dirCodeByte} instead of ${slot + 1}.`,
    };
  }

  const row: ResidentRow = {
    directoryCode,
    name,
    type: deviceOnly ? 'Device' : 'Resident',
    hidden: false,
    areaCode: '',
    areaCodeIndex: null,
    phone,
    entryCode: devType === 'access_code' ? deviceNumber : '',
    securityLevel: '',
    elevatorRef: '',
    floor: '',
    cards: devType === 'card' && deviceNumber ? [deviceNumber] : [],
    entryOffset: offset,
    recordOffset: offset,
    slotIndex: slot,
    dirCodeByte,
    deviceOnly,
    devType,
    deviceNumber,
    timeZones,
    relayMode,
  };
  return { row, anomaly };
}

// Decodes all populated 1812 slots (`0..99`), preserving raw empty slots and flagging populated DirCode mismatches.
export function residentRows1812(buf: Buffer): ResidentRowsResult1812 {
  assertData1812(buf);
  const rows: ResidentRow[] = [];
  const anomalies: DirCodeAnomaly1812[] = [];
  for (let slot = 0; slot < RESIDENT_SLOT_COUNT; slot++) {
    if (isSlotEmpty1812(buf, slot)) continue;
    const { row, anomaly } = decodeSlotRow(buf, slot);
    rows.push(row);
    if (anomaly) anomalies.push(anomaly);
  }
  return { rows, anomalies, baseOk: anomalies.length === 0 };
}

// Builds `WorkingState['residents']` rows from a `data1812.bin` image, exposing DirCode anomalies for `base_ok`.
export function workingResidents1812(buf: Buffer): {
  residents: (Omit<
    ResidentRow,
    | 'areaCodeIndex'
    | 'cards'
    | 'note'
    | 'email'
    | 'portalEnabled'
    | 'portalInvited'
    | 'portalUsername'
  > & { rawDevicePhone?: string })[];
  anomalies: DirCodeAnomaly1812[];
  baseOk: boolean;
} {
  const { rows, anomalies, baseOk } = residentRows1812(buf);
  const residents = rows.map((row) => {
    const rawPhoneBuf =
      row.deviceOnly && row.entryOffset !== null
        ? buf.subarray(
            row.entryOffset + RESIDENT_PHONE_OFF,
            row.entryOffset + RESIDENT_PHONE_OFF + RESIDENT_PHONE_SIZE,
          )
        : null;
    const rawDevicePhone =
      rawPhoneBuf && rawPhoneBuf.some((byte) => byte !== 0x00)
        ? rawPhoneBuf.toString('hex')
        : undefined;
    return {
      directoryCode: row.directoryCode,
      name: row.name,
      type: row.type,
      hidden: false,
      areaCode: '',
      phone: row.phone,
      entryCode: row.entryCode,
      securityLevel: '' as const,
      floor: '' as const,
      elevatorRef: '' as const,
      entryOffset: row.entryOffset,
      recordOffset: row.recordOffset,
      slotIndex: row.slotIndex,
      dirCodeByte: row.dirCodeByte,
      deviceOnly: row.deviceOnly,
      devType: row.devType,
      deviceNumber: row.deviceNumber,
      timeZones: row.timeZones,
      relayMode: row.relayMode,
      ...(rawDevicePhone !== undefined && { rawDevicePhone }),
    };
  });
  return { residents, anomalies, baseOk };
}

// Lists vacant slot keys across all 100 slots (`'01'..'50'` and `'dev-51'..'dev-100'`).
export function emptySlots1812(buf: Buffer): string[] {
  assertData1812(buf);
  const out: string[] = [];
  for (let slot = 0; slot < RESIDENT_SLOT_COUNT; slot++) {
    if (isSlotEmpty1812(buf, slot)) out.push(slotKey1812(slot));
  }
  return out;
}

// Counts named directory slots (`0..49`) and total slots (`0..99`) carrying a device number.
export function residentCounts1812(buf: Buffer): ResidentCounts1812 {
  const { rows } = residentRows1812(buf);
  let residentsCount = 0;
  let cardsCount = 0;
  for (const row of rows) {
    if (!row.deviceOnly && row.name.trim()) residentsCount++;
    if (row.devType && row.deviceNumber) cardsCount++;
  }
  return { residentsCount, cardsCount };
}

// Finds duplicate `(devType, deviceNumber)` values across slots `0..99` and duplicate `dirCodeByte` values in `0..49`.
export function findDuplicates1812(buf: Buffer): Duplicate1812[] {
  const { rows } = residentRows1812(buf);
  const out: Duplicate1812[] = [];
  const dirCodes = new Map<number, string[]>();
  const devices = new Map<string, { devType: DevType1812; numeric: number; holders: string[] }>();

  for (const row of rows) {
    const label = row.name.trim() ? `${row.directoryCode} (${row.name.trim()})` : row.directoryCode;
    if (
      !row.deviceOnly &&
      row.dirCodeByte !== undefined &&
      row.dirCodeByte !== 0x00 &&
      row.dirCodeByte !== DATA1812_FILL_BYTE
    ) {
      const list = dirCodes.get(row.dirCodeByte) ?? [];
      list.push(label);
      dirCodes.set(row.dirCodeByte, list);
    }
    if (!row.devType || !row.deviceNumber) continue;
    const numeric = Number(row.deviceNumber);
    const key = `${row.devType}:${numeric}`;
    const existing = devices.get(key);
    if (existing) {
      existing.holders.push(label);
      continue;
    }
    devices.set(key, { devType: row.devType, numeric, holders: [label] });
  }

  for (const [code, holders] of dirCodes) {
    if (holders.length < 2) continue;
    const value = String(code).padStart(2, '0');
    out.push({
      kind: 'directoryCode',
      value,
      holders,
      text: `Directory code ${value} is used ${holders.length} times (${holders.join('; ')}).`,
    });
  }

  for (const { devType, numeric, holders } of devices.values()) {
    if (holders.length < 2) continue;
    const value = formatDeviceNumber1812(devType, numeric);
    const devLabel = devType.replace('_', ' ');
    out.push({
      kind: 'device',
      devType,
      value,
      holders,
      text: `${devLabel} ${value} is assigned to ${holders.join(' and ')}.`,
    });
  }

  return out;
}

function validateName1812(raw: unknown, requireNonEmpty: boolean): string {
  const name = scalarInputText1812(raw, 'Name');
  if (name.length > RESIDENT_NAME_SIZE) {
    throw httpError(`Name must be at most ${RESIDENT_NAME_SIZE} characters.`, 400);
  }
  if (requireNonEmpty && !name.trim()) {
    throw httpError('A name is required.', 400);
  }
  return name;
}

function validatePhone1812(raw: unknown, slot: number): string {
  const phone = scalarInputText1812(raw, 'Phone number').trim();
  if (!phone) return '';
  if (slot >= RESIDENT_DIR_SLOTS) {
    throw httpError(`Device-only slot ${slotKey1812(slot)} cannot store a phone number.`, 400);
  }
  if (slot < PHONE_MIN_SLOT_1812) {
    throw httpError(
      `Phone numbers are only supported on directory codes ${PHONE_MIN_DIR_CODE_1812}..${RESIDENT_DIR_SLOTS} (slot ${slotKey1812(slot)} cannot have a phone number).`,
      400,
    );
  }
  if (phone.length > RESIDENT_PHONE_SIZE) {
    throw httpError(`Phone number must be at most ${RESIDENT_PHONE_SIZE} characters.`, 400);
  }
  if (!PHONE_PATTERN_1812.test(phone)) {
    throw httpError('Phone number may only contain digits and * # , - ( ).', 400);
  }
  return phone;
}

function normalizeDevType1812(raw: unknown): DevType1812 | '' {
  const value = scalarInputText1812(raw, 'Device type').trim();
  if (!value) return '';
  if (!isDevType1812(value)) {
    throw httpError(
      `Invalid device type "${value}". Expected card, transmitter, access_code, or other.`,
      400,
    );
  }
  return value;
}

function normalizeRelayMode1812(raw: unknown): RelayMode1812 {
  const value = scalarInputText1812(raw, 'Relay mode').trim().toLowerCase();
  if (value === 'momentary' || value === 'hold') return value;
  throw httpError(`Invalid relay mode "${value}". Expected momentary or hold.`, 400);
}

function normalizeTimeZones1812(raw: unknown): number[] {
  if (!Array.isArray(raw) || raw.length > 7) {
    throw httpError('Time zones must be an array of up to 7 integers 0..6.', 400);
  }
  return raw.map((item) => {
    if (typeof item === 'number') {
      if (!Number.isInteger(item) || item < 0 || item > 6) {
        throw httpError(`Invalid time zone index "${item}".`, 400);
      }
      return item;
    }
    if (typeof item === 'string' && /^\d+$/.test(item.trim())) {
      const num = Number(item.trim());
      if (num >= 0 && num <= 6) return num;
    }
    throw httpError('Time zone entries must be integers 0..6.', 400);
  });
}

function resolveDeviceEdit(
  edit: ResidentEdit1812,
  currentDevType: DevType1812 | '',
  currentDevice: number | null,
): { devType: DevType1812 | ''; device: number | null } {
  const hasExplicitDevType = edit.devType !== undefined;
  const hasExplicitDevice = edit.deviceNumber !== undefined;

  if (hasExplicitDevType || hasExplicitDevice) {
    const devType = hasExplicitDevType ? normalizeDevType1812(edit.devType) : currentDevType;
    if (!devType) return { devType: '', device: null };
    const rawNumber = hasExplicitDevice
      ? scalarInputText1812(edit.deviceNumber, 'Device number').trim()
      : currentDevice !== null
        ? String(currentDevice)
        : '';
    if (!rawNumber) return { devType: '', device: null };
    return { devType, device: parseDeviceNumber1812(devType, rawNumber) };
  }

  if (edit.entryCode !== undefined) {
    const rawCode = scalarInputText1812(edit.entryCode, 'Entry code').trim();
    if (!rawCode) {
      return currentDevType === 'access_code'
        ? { devType: '', device: null }
        : { devType: currentDevType, device: currentDevice };
    }
    return { devType: 'access_code', device: parseDeviceNumber1812('access_code', rawCode) };
  }

  if (edit.cards !== undefined) {
    if (!Array.isArray(edit.cards)) throw httpError('Cards must be an array.', 400);
    let first = '';
    if (edit.cards.length > 0) {
      const item: unknown = edit.cards[0];
      if (typeof item !== 'string' && !(typeof item === 'number' && Number.isFinite(item))) {
        throw httpError('Card number must be text', 400);
      }
      first = String(item).trim();
    }
    if (!first) {
      return currentDevType === 'card'
        ? { devType: '', device: null }
        : { devType: currentDevType, device: currentDevice };
    }
    return { devType: 'card', device: parseDeviceNumber1812('card', first) };
  }

  return { devType: currentDevType, device: currentDevice };
}

function assertNoDuplicateDevice(
  buf: Buffer,
  targetSlot: number,
  devType: DevType1812 | '',
  device: number | null,
): void {
  if (!devType || device === null) return;
  const targetTypeByte = encodeDevType1812(devType);
  for (let slot = 0; slot < RESIDENT_SLOT_COUNT; slot++) {
    if (slot === targetSlot || isSlotEmpty1812(buf, slot)) continue;
    const offset = slotOffset1812(slot);
    if (buf[offset + RESIDENT_DEV_TYPE_OFF] !== targetTypeByte) continue;
    const existing = readUint24LE(buf, offset + RESIDENT_DEVICE_OFF);
    if (existing !== device) continue;
    throw httpError(
      `${devType.replace('_', ' ')} ${formatDeviceNumber1812(devType, device)} is already assigned to ${slotKey1812(slot)}.`,
      409,
    );
  }
}

function writeSlotFields1812(
  buf: Buffer,
  slot: number,
  fields: {
    name: string;
    phone: string;
    devType: DevType1812 | '';
    device: number | null;
    timeZones: readonly number[];
    relayMode: RelayMode1812;
  },
): void {
  const offset = slotOffset1812(slot);
  const deviceOnly = slot >= RESIDENT_DIR_SLOTS;
  writeAscii1812(buf, offset + RESIDENT_NAME_OFF, RESIDENT_NAME_SIZE, fields.name, 0x00);
  buf[offset + RESIDENT_DIR_CODE_OFF] = deviceOnly ? DATA1812_FILL_BYTE : slot + 1;
  if (!deviceOnly) {
    writeAscii1812(buf, offset + RESIDENT_PHONE_OFF, RESIDENT_PHONE_SIZE, fields.phone, 0x00);
  }
  buf[offset + RESIDENT_DEV_TYPE_OFF] = encodeDevType1812(fields.devType);
  writeUint24LE(buf, offset + RESIDENT_DEVICE_OFF, fields.devType ? fields.device : null);
  buf[offset + RESIDENT_TZ_MORH_OFF] = encodeTzMorh1812(fields.timeZones, fields.relayMode);
  // `+0x29..+0x2A` padding bytes are intentionally preserved untouched.
}

function resolveTargetSlot(edit: ResidentEdit1812): number {
  if (edit.slotIndex !== undefined && edit.slotIndex !== null && edit.slotIndex !== '') {
    return parseSlotKey1812(
      typeof edit.slotIndex === 'number'
        ? edit.slotIndex
        : scalarInputText1812(edit.slotIndex, 'Slot index'),
    );
  }
  if (
    edit.directoryCode !== undefined &&
    edit.directoryCode !== null &&
    edit.directoryCode !== ''
  ) {
    return parseSlotKey1812(
      typeof edit.directoryCode === 'number'
        ? edit.directoryCode
        : scalarInputText1812(edit.directoryCode, 'Directory code'),
    );
  }
  throw httpError('A directory code or slot index is required.', 400);
}

// Applies partial edits to an existing populated slot, preserving untouched empty slots and `+0x29..+0x2A` padding.
export function applyResidentEdit1812(buf: Buffer, edit: ResidentEdit1812): Buffer {
  assertData1812(buf);
  const slot = resolveTargetSlot(edit);
  if (isSlotEmpty1812(buf, slot)) {
    throw httpError(`No entry in slot ${slotKey1812(slot)}.`, 404);
  }
  const offset = slotOffset1812(slot);
  const deviceOnly = slot >= RESIDENT_DIR_SLOTS;
  const currentName = readAscii1812(buf, offset + RESIDENT_NAME_OFF, RESIDENT_NAME_SIZE);
  const currentPhone = deviceOnly
    ? ''
    : readAscii1812(buf, offset + RESIDENT_PHONE_OFF, RESIDENT_PHONE_SIZE);
  const currentDevType = decodeDevType1812(buf[offset + RESIDENT_DEV_TYPE_OFF] ?? 0xff);
  const currentDevice = currentDevType ? readUint24LE(buf, offset + RESIDENT_DEVICE_OFF) : null;
  const currentTz = decodeTzMorh1812(buf[offset + RESIDENT_TZ_MORH_OFF] ?? 0xff);

  const name = edit.name !== undefined ? validateName1812(edit.name, !deviceOnly) : currentName;
  const phone = edit.phone !== undefined ? validatePhone1812(edit.phone, slot) : currentPhone;
  const { devType, device } = resolveDeviceEdit(edit, currentDevType, currentDevice);
  const timeZones =
    edit.timeZones !== undefined ? normalizeTimeZones1812(edit.timeZones) : currentTz.timeZones;
  const relayMode =
    edit.relayMode !== undefined ? normalizeRelayMode1812(edit.relayMode) : currentTz.relayMode;

  assertNoDuplicateDevice(buf, slot, devType, device);

  const out = Buffer.from(buf);
  writeSlotFields1812(out, slot, { name, phone, devType, device, timeZones, relayMode });
  return out;
}

function findFirstEmptySlot(buf: Buffer, start: number, end: number): number {
  for (let slot = start; slot < end; slot++) {
    if (isSlotEmpty1812(buf, slot)) return slot;
  }
  return -1;
}

// Adds a new resident or device entry into an explicit empty slot or the first vacant slot (`50..99` when `deviceOnly: true`, else `0..49`).
// `opts.allowDuplicateDevices` is internal to `buildData1812` so pulled boards with pre-existing duplicate devices rebuild without throwing.
export function addEntry1812(
  buf: Buffer,
  entry: ResidentEdit1812,
  opts?: { allowDuplicateDevices?: boolean },
): Buffer {
  assertData1812(buf);
  const hasSlot =
    (entry.slotIndex !== undefined && entry.slotIndex !== null && entry.slotIndex !== '') ||
    (entry.directoryCode !== undefined &&
      entry.directoryCode !== null &&
      entry.directoryCode !== '');
  const wantDeviceOnly = !hasSlot && entry.deviceOnly === true;
  const slot = hasSlot
    ? resolveTargetSlot(entry)
    : wantDeviceOnly
      ? findFirstEmptySlot(buf, RESIDENT_DIR_SLOTS, RESIDENT_SLOT_COUNT)
      : findFirstEmptySlot(buf, 0, RESIDENT_DIR_SLOTS);
  if (slot < 0) {
    throw httpError(
      wantDeviceOnly
        ? `All ${RESIDENT_SLOT_COUNT - RESIDENT_DIR_SLOTS} device-only slots are full. Remove one first.`
        : `All ${RESIDENT_DIR_SLOTS} resident slots are full. Remove one first.`,
      409,
    );
  }
  if (!isSlotEmpty1812(buf, slot)) {
    throw httpError(`Slot ${slotKey1812(slot)} is already in use.`, 409);
  }

  const deviceOnly = slot >= RESIDENT_DIR_SLOTS;
  const name = validateName1812(entry.name, !deviceOnly);
  const phone = entry.phone !== undefined ? validatePhone1812(entry.phone, slot) : '';
  const { devType, device } = resolveDeviceEdit(entry, '', null);
  if (deviceOnly && !name.trim() && (!devType || device === null)) {
    throw httpError('A device-only slot requires a device number or name.', 400);
  }
  const timeZones = entry.timeZones !== undefined ? normalizeTimeZones1812(entry.timeZones) : [];
  const relayMode =
    entry.relayMode !== undefined ? normalizeRelayMode1812(entry.relayMode) : 'momentary';

  if (!opts?.allowDuplicateDevices) assertNoDuplicateDevice(buf, slot, devType, device);

  const out = Buffer.from(buf);
  if (deviceOnly) {
    const offset = slotOffset1812(slot);
    out.fill(0x00, offset + RESIDENT_PHONE_OFF, offset + RESIDENT_PHONE_OFF + RESIDENT_PHONE_SIZE);
  }
  writeSlotFields1812(out, slot, { name, phone, devType, device, timeZones, relayMode });
  return out;
}

// Clears a populated slot to `0xFF` (`+0x00..+0x28`), preserving `+0x29..+0x2A` padding and all other slots.
export function deleteResident1812(buf: Buffer, slotOrKey: string | number): Buffer {
  assertData1812(buf);
  const slot = parseSlotKey1812(slotOrKey);
  if (isSlotEmpty1812(buf, slot)) {
    throw httpError(`No entry in slot ${slotKey1812(slot)}.`, 404);
  }
  const out = Buffer.from(buf);
  const offset = slotOffset1812(slot);
  out.fill(DATA1812_FILL_BYTE, offset, offset + RESIDENT_TZ_MORH_OFF + 1);
  return out;
}

// Pure key-level portal check: rejects explicit device-only keys (`dev-51`..`dev-100` or numeric >= 51).
export function isPortalBindableKey1812(rawCode: string, codeKey: string): boolean {
  const trimmed = rawCode.trim();
  const numeric = Number(codeKey);
  if (/^dev-/i.test(trimmed) || (Number.isInteger(numeric) && numeric >= RESIDENT_DIR_SLOTS + 1))
    return false;
  return true;
}

// True only for resident directory slots `0..49` (never device-only slots `50..99`).
export function portalEligible1812(
  row: Pick<ResidentRow, 'type' | 'deviceOnly' | 'slotIndex'>,
): boolean {
  return (
    row.type === 'Resident' &&
    !row.deviceOnly &&
    (row.slotIndex === undefined || (row.slotIndex >= 0 && row.slotIndex < RESIDENT_DIR_SLOTS))
  );
}

// Validates a Series 1812 Resident Portal `phone` change request against raw 20-char rules and DirCode 24..50.
export function validatePortalPhonePayload1812(
  unit: ResidentRow,
  rawPayload: unknown,
): Record<string, unknown> {
  if (
    unit.deviceOnly ||
    unit.type === 'Device' ||
    (unit.slotIndex !== undefined && unit.slotIndex >= RESIDENT_DIR_SLOTS)
  ) {
    throw httpError('Device-only slots cannot store a phone number.', 400);
  }
  const dirCode =
    unit.dirCodeByte ??
    (unit.slotIndex !== undefined ? unit.slotIndex + 1 : Number(noteKey(unit.directoryCode)));
  if (Number.isInteger(dirCode) && dirCode >= 1 && dirCode < PHONE_MIN_DIR_CODE_1812) {
    throw httpError(
      'Phone numbers are only supported on directory codes 24..50 on Series 1812 gates.',
      400,
    );
  }
  const payloadObj =
    rawPayload && typeof rawPayload === 'object' && !Array.isArray(rawPayload)
      ? (rawPayload as Record<string, unknown>)
      : {};
  if (
    payloadObj.phone !== undefined &&
    typeof payloadObj.phone !== 'string' &&
    typeof payloadObj.phone !== 'number'
  ) {
    throw httpError('Phone number must be text or digits.', 400);
  }
  const phone = String(payloadObj.phone ?? '').trim();
  if (!phone) throw httpError('A phone number is required.', 400);
  if (phone.length > RESIDENT_PHONE_SIZE)
    throw httpError('Phone number must be at most 20 characters.', 400);
  if (!/^[0-9*#,\-()]+$/.test(phone)) {
    throw httpError('Phone number may only contain digits and * # , - ( ).', 400);
  }
  return { ...payloadObj, phone };
}

// True when a slot holds a device-only entry or a non-`access_code` credential (so entry-code reroll must refuse).
export function deviceSlotHolds1812(
  row: Pick<ResidentRow, 'type' | 'deviceOnly' | 'devType'>,
): boolean {
  return (
    row.type === 'Device' ||
    row.deviceOnly === true ||
    (Boolean(row.devType) && row.devType !== 'access_code')
  );
}
