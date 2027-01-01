/**
 * @module src/gate-state
 *
 * The gate's working copy as plain values, and the board files built from them.
 *
 * Tables (all keyed by the gate's phone number; the values are the text the app shows):
 *   gate_residents  one row per directory code (name, type, hidden, phone, entry code, security level, …)
 *   gate_cards      one row per used card slot (card number, directory code)
 *   gate_settings   one row per names.bin setting (the master code left out)
 *   gate_working    the directory code digits, area-code layout and table, the directory's middle-entry pointer, the
 *                   undecoded non-blank bytes (extra), the file sizes, and whether the base passed the round-trip check
 *   gate_state      the round-trip and rebuild checks of the latest pull
 * The board files to show, compare or send are built from the base copy (gate_files, what the gate holds) and these
 * values: buildFiles, with the master code saved with the gate's login (managed_gates; kept out of these tables). The
 * base also gives the blocks a send uploads (those that differ from it).
 *
 * Round-trip check: the decoded values are written back into a copy of the pulled files whose decoded bytes were
 * first overwritten, and the copy must come out byte for byte the same as the pull. That shows the files can be
 * built from these values. Rebuild check: the files are built from blank ones with the values alone (and the master
 * code from managed_gates) and must match the pull too, so no byte is known only from a stored file.
 */
import {
  bcd,
  CARD_RECORD_SIZE,
  forEachCardRecord,
  NAMES_DIR_DIGITS_OFFSET,
  NAMES_ENTRY_SIZE,
  NAMES_MIDDLE_POINTER_OFFSET,
  namesDirDigits,
  namesLayout,
  parseNamesBin,
  PHONE_RECORD_SIZE,
  readPhoneFields,
  residentRows,
} from './board-files.ts';
import { all, one, run, transaction, type Store, phoneDigits } from './db.ts';
import { getFamilyAdapter } from './families/index.ts';
import { noteKey } from './notes.ts';
import {
  GATE_SETTING_FIELDS,
  RELAY1_RANGE_TO_MIRROR,
  WRITTEN_FIELDS,
  decodeGateSettings,
  keepUnusedMasks,
  syncRelay1RangeToMirror,
} from './gate-settings.ts';
import {
  addEntry,
  addStoredEntry,
  applyResidentEdit,
  convertAreaCodeMode,
  convertDirDigits,
  encodeBcd,
  findPhoneRecord,
  removeDirectoryCode,
  type BoardBuffers,
  type EditOptions,
  type ResidentEdit,
} from './residents-edit.ts';
import type { AreaCodeMode, ResidentRow, SystemFamily } from './types.ts';
import { httpError } from './errors.ts';
import { toText } from './text.ts';

const SCRAMBLE = 0xaa;
const MAX_OFFSETS = 10;
const DIRECTORY_REGION = 0xc00; // where the area-code table and directory start (in either layout)
/**
 * names.bin ranges DoorKing32 fills with spaces on every send ([from, to)); the other undecoded bytes it fills with 0xFF.
 */
const BLANK_SPACES: [number, number][] = [
  [0x100, 0x114],
  [0x144, 0x145],
  [0x179, 0x18d],
];

/** rawCode: the record's bytes 2-3 as hex when they aren't a directory code (e.g. a mass-enabled AB record). */
interface GateCard {
  slot: number;
  cardNumber: string;
  directoryCode: string | null;
  rawCode?: string;
}
export interface RoundTripProblem {
  file: string;
  bytes: number;
  offsets: string[];
  settings?: string[];
  error?: string;
}
interface RoundTrip {
  ok: boolean;
  problems: RoundTripProblem[];
  carried: string[];
}
interface RebuildCheck {
  ok: boolean;
  problems: RoundTripProblem[];
}
type BuildOptions = EditOptions & { masterCode?: string };
type ResidentValues = Pick<
  ResidentRow,
  | 'directoryCode'
  | 'name'
  | 'type'
  | 'hidden'
  | 'areaCode'
  | 'phone'
  | 'entryCode'
  | 'securityLevel'
  | 'floor'
  | 'elevatorRef'
> &
  Partial<
    Pick<
      ResidentRow,
      | 'entryOffset'
      | 'recordOffset'
      | 'slotIndex'
      | 'dirCodeByte'
      | 'deviceOnly'
      | 'devType'
      | 'deviceNumber'
      | 'timeZones'
      | 'relayMode'
    >
  > & { rawAreaIndex?: number; rawEntryCode?: string; rawDevicePhone?: string };
/**
 * The working copy as values.
 * areaCodes: the area-code table, one entry per slot (null = free); middlePointer: names.bin 0xF8-0xFA as hex.
 * extra: the names.bin bytes before the directory that nothing decodes and that aren't blank (0xFF, or a space in
 * BLANK_SPACES), as { "037": "01" } (hex offset: hex bytes); sizes: the files' lengths.
 */
export interface WorkingState {
  systemFamily?: SystemFamily;
  dirDigits: number;
  areaCodeMode: AreaCodeMode;
  areaCodes: (string | null)[];
  middlePointer: string;
  residents: ResidentValues[];
  cards: GateCard[];
  settings: Record<string, string>;
  extra?: Record<string, string>;
  sizes?: { names: number; phone: number; cards: number } | Record<string, number>;
}

/** Display labels for resident/vendor fields shown in change diffs and conflict views. */
export const RESIDENT_FIELD_LABELS: Record<string, string> = {
  name: 'Name',
  type: 'Type',
  hidden: 'Hidden',
  areaCode: 'Area code',
  phone: 'Phone',
  entryCode: 'Entry code',
  securityLevel: 'Security',
  floor: 'Floor',
  elevatorRef: 'Elevator',
  cards: 'Cards',
};
type ValueField = Exclude<
  keyof ResidentValues,
  | 'directoryCode'
  | 'entryOffset'
  | 'recordOffset'
  | 'rawAreaIndex'
  | 'rawEntryCode'
  | 'rawDevicePhone'
>;
const VALUE_FIELDS = Object.keys(RESIDENT_FIELD_LABELS).filter(
  (key): key is ValueField => key !== 'cards',
);
const written = WRITTEN_FIELDS;

/**
 * Which names.bin bytes before the directory the values cover: every setting (the master code too), the directory
 * code digits, the middle-entry pointer and the area-code table.
 *
 * @param names - Raw `names.bin` buffer.
 * @param mode - Its area-code mode.
 * @returns `Uint8Array` result.
 */
function coveredHeader(names: Buffer, mode: AreaCodeMode | null): Uint8Array {
  const { areaCodeOffset, areaCodeSlots, directoryOffset } = namesLayout(names, mode);
  const covered = new Uint8Array(Math.min(directoryOffset, names.length));
  const mark = (from: number, to: number) => covered.fill(1, from, Math.min(to, covered.length));
  for (const field of GATE_SETTING_FIELDS) mark(field.offset, field.offset + field.type.size);
  mark(RELAY1_RANGE_TO_MIRROR, RELAY1_RANGE_TO_MIRROR + 2);
  mark(NAMES_DIR_DIGITS_OFFSET, NAMES_DIR_DIGITS_OFFSET + 1);
  mark(NAMES_MIDDLE_POINTER_OFFSET, NAMES_MIDDLE_POINTER_OFFSET + 3);
  mark(areaCodeOffset, areaCodeOffset + areaCodeSlots * 2);
  return covered;
}
const blankByte = (offset: number): number =>
  BLANK_SPACES.some(([a, b]) => offset >= a && offset < b) ? 0x20 : 0xff;

/**
 * The undecoded, non-blank names.bin bytes before the directory, as runs: { "037": "01" }.
 *
 * @param names - Raw `names.bin` buffer.
 * @param mode - Its area-code mode.
 * @returns `Record<string, string>` result.
 */
function extraBytes(names: Buffer, mode: AreaCodeMode | null): Record<string, string> {
  const covered = coveredHeader(names, mode);
  const odd = (offset: number) => !covered[offset] && names[offset] !== blankByte(offset);
  const out: Record<string, string> = {};
  for (let offset = 0; offset < covered.length; offset++) {
    if (!odd(offset)) continue;
    let end = offset + 1;
    while (end < covered.length && odd(end)) end++;
    out[offset.toString(16).padStart(3, '0')] = names.toString('hex', offset, end);
    offset = end;
  }
  return out;
}

/**
 * Writes extra bytes back (only where nothing else is decoded).
 *
 * @param names - Raw `names.bin` buffer.
 * @param mode - Its area-code mode.
 * @param [extra] - Additional text or options.
 */
function writeExtra(
  names: Buffer,
  mode: AreaCodeMode | null,
  extra: Record<string, string> = {},
): void {
  const covered = coveredHeader(names, mode);
  for (const [off, hex] of Object.entries(extra)) {
    const at = parseInt(off, 16);
    Buffer.from(hex, 'hex').forEach((byte, i) => {
      if (at + i < covered.length && !covered[at + i]) names[at + i] = byte;
    });
  }
}

/**
 * Every used card slot: card number (5 digits) and directory code ('' = none, null = not a directory code).
 *
 * @param cards - Raw `cards.bin` buffer or list of card numbers.
 * @returns `GateCard[]` result.
 */
export function cardSlots(cards: Buffer): GateCard[] {
  const out: GateCard[] = [];
  forEachCardRecord(cards, (rec, offset) => {
    const code = bcd(rec.subarray(2, 4));
    out.push({
      slot: offset / CARD_RECORD_SIZE,
      cardNumber: String(rec.readUInt16BE(0)).padStart(5, '0'),
      directoryCode: code,
      ...(code === null && { rawCode: rec.toString('hex', 2, 4) }),
    });
  });
  return out;
}

/**
 * cards.bin built from its slots (all other slots free).
 *
 * @param size - Byte length or count.
 * @param slots - `GateCard[]` value.
 * @returns `Buffer` result.
 */
export function buildCards(size: number, slots: GateCard[]): Buffer {
  const out = Buffer.alloc(size, 0xff);
  for (const card of slots) {
    out.writeUInt16BE(Number(card.cardNumber), card.slot * CARD_RECORD_SIZE);
    const code =
      card.directoryCode !== null
        ? encodeBcd(card.directoryCode, 2)
        : card.rawCode
          ? Buffer.from(card.rawCode, 'hex')
          : null;
    if (code) code.copy(out, card.slot * CARD_RECORD_SIZE + 2);
  }
  return out;
}

const rawEntryMatches = (resident: ResidentValues): boolean =>
  resident.rawEntryCode !== undefined &&
  /^[0-9a-f]{4}$/i.test(resident.rawEntryCode) &&
  (bcd(Buffer.from(resident.rawEntryCode, 'hex')) ?? '') === resident.entryCode;

const rawAreaIndexMatches = (
  resident: ResidentValues,
  table: (string | null)[],
  mode: AreaCodeMode,
): resident is ResidentValues & { rawAreaIndex: number } => {
  const idx = resident.rawAreaIndex;
  const maxIdx = mode === 10 ? 14 : 254;
  return (
    idx !== undefined &&
    Number.isInteger(idx) &&
    idx >= 0 &&
    idx <= maxIdx &&
    (table[idx] ?? '') === resident.areaCode
  );
};

function applyRawAreaIndex(
  bufs: BoardBuffers,
  resident: ResidentValues,
  table: (string | null)[],
  mode: AreaCodeMode,
): void {
  if (!rawAreaIndexMatches(resident, table, mode)) return;
  const offset = findPhoneRecord(bufs.phone, resident.directoryCode);
  if (offset === null) return;
  bufs.phone[offset + 2] =
    mode === 10
      ? (resident.rawAreaIndex << 4) | ((bufs.phone[offset + 2] ?? 0) & 0x0f)
      : resident.rawAreaIndex;
}

function applyRawEntryCode(bufs: BoardBuffers, resident: ResidentValues): void {
  if (!rawEntryMatches(resident) || !resident.rawEntryCode) return;
  const offset = findPhoneRecord(bufs.phone, resident.directoryCode);
  if (offset === null) return;
  Buffer.from(resident.rawEntryCode, 'hex').copy(bufs.phone, offset + 6);
}

function residentValues(bufs: BoardBuffers): ResidentValues[] {
  const { areaCodeMode, areaCodes } = parseNamesBin(bufs.names, bufs.areaCodeMode);
  return residentRows(bufs).rows.map((resident) => {
    let rawAreaIndex: number | undefined;
    let rawEntryCode: string | undefined;
    if (resident.recordOffset !== null) {
      const rec = bufs.phone.subarray(
        resident.recordOffset,
        resident.recordOffset + PHONE_RECORD_SIZE,
      );
      const { areaCodeIndex } = readPhoneFields(rec, areaCodeMode);
      const resolved = resident.areaCode ? areaCodes.indexOf(resident.areaCode) : -1;
      const expected = resolved < 0 ? null : resolved;
      if (areaCodeIndex !== null && areaCodeIndex !== expected) rawAreaIndex = areaCodeIndex;
      const entryBytes = rec.subarray(6, 8);
      if (!encodeBcd(resident.entryCode, 2).equals(entryBytes)) {
        rawEntryCode = entryBytes.toString('hex');
      }
    }
    return {
      ...Object.fromEntries(VALUE_FIELDS.map((key) => [key, resident[key]])),
      directoryCode: resident.directoryCode,
      entryOffset: resident.entryOffset,
      recordOffset: resident.recordOffset,
      ...(rawAreaIndex !== undefined && { rawAreaIndex }),
      ...(rawEntryCode !== undefined && { rawEntryCode }),
    } as ResidentValues;
  });
}

/**
 * The values in a set of board files.
 *
 * @param bufs - Working-copy board buffers (`names`, `phone`, `cards`).
 * @returns `WorkingState` result.
 */
export function decodeWorking(bufs: BoardBuffers): WorkingState {
  return {
    dirDigits: namesDirDigits(bufs.names),
    areaCodeMode: namesLayout(bufs.names, bufs.areaCodeMode).areaCodeMode,
    areaCodes: parseNamesBin(bufs.names, bufs.areaCodeMode).areaCodes,
    middlePointer: bufs.names.toString(
      'hex',
      NAMES_MIDDLE_POINTER_OFFSET,
      NAMES_MIDDLE_POINTER_OFFSET + 3,
    ),
    residents: residentValues(bufs),
    cards: cardSlots(bufs.cards),
    settings: Object.fromEntries(
      decodeGateSettings(bufs.names)
        .filter((setting) => !setting.secret)
        .map((setting) => [setting.key, setting.value]),
    ),
    extra: extraBytes(bufs.names, bufs.areaCodeMode),
    sizes: { names: bufs.names.length, phone: bufs.phone.length, cards: bufs.cards.length },
  };
}

const differs = (a: ResidentValues, b: ResidentValues): boolean =>
  VALUE_FIELDS.some((key) => String(a[key]) !== String(b[key])) ||
  a.rawAreaIndex !== b.rawAreaIndex ||
  a.rawEntryCode !== b.rawEntryCode;
const editOf = (resident: ResidentValues): ResidentEdit => ({
  directoryCode: resident.directoryCode,
  name: resident.name,
  vendor: resident.type === 'Vendor',
  hidden: resident.hidden,
  areaCode: resident.areaCode,
  phone: resident.phone,
  ...(!rawEntryMatches(resident) && { entryCode: resident.entryCode }),
  securityLevel: resident.securityLevel,
  elevatorRef: resident.elevatorRef,
  floor: resident.floor,
});

/**
 * The area-code table written in names.bin's current layout.
 *
 * @param names - Raw `names.bin` buffer.
 * @param mode - Its area-code mode.
 * @param codes - `(string | null)[]` value.
 */
function writeAreaCodes(names: Buffer, mode: AreaCodeMode | null, codes: (string | null)[]): void {
  const { areaCodeOffset, areaCodeSlots } = namesLayout(names, mode);
  for (let i = 0; i < areaCodeSlots && areaCodeOffset + i * 2 + 2 <= names.length; i++) {
    (codes[i] ? encodeBcd(codes[i], 2) : Buffer.from([0xff, 0xff])).copy(
      names,
      areaCodeOffset + i * 2,
    );
  }
}

/**
 * Puts the directory entries in the working copy's order (by each row's entryOffset). New codes are inserted in
 * name order like any add, but where an entry ends up also depends on the names at the time it was added.
 *
 * @param names - Raw `names.bin` buffer.
 * @param mode - Its area-code mode.
 * @param residents - `ResidentValues[]` value.
 */
function orderDirectory(
  names: Buffer,
  mode: AreaCodeMode | null,
  residents: ResidentValues[],
): void {
  const dir = parseNamesBin(names, mode).directory;
  const byCode = new Map(
    dir.map((entry) => [
      entry.directoryCode,
      names.subarray(entry.entryOffset, entry.entryOffset + NAMES_ENTRY_SIZE),
    ]),
  );
  const placed = residents.filter(
    (resident): resident is ResidentValues & { entryOffset: number } =>
      resident.entryOffset !== null && resident.entryOffset !== undefined,
  );
  const order = placed
    .sort((a, b) => a.entryOffset - b.entryOffset)
    .map((resident) => resident.directoryCode);
  if (
    byCode.size !== dir.length ||
    order.length !== dir.length ||
    order.some((code) => !byCode.has(code))
  )
    return;
  const entries = order.flatMap((code) => {
    const slice = byCode.get(code);
    return slice ? [Buffer.from(slice)] : [];
  });
  const start = namesLayout(names, mode).directoryOffset;
  entries.forEach((entry, i) => entry.copy(names, start + i * NAMES_ENTRY_SIZE));
}

/**
 * Puts the phone records in the working copy's order (by each row's recordOffset), in the record slots the edits
 * left in use, as orderDirectory does for the directory. They stay as they are unless every record has a distinct
 * stored position.
 *
 * @param bufs - Working-copy board buffers (`names`, `phone`, `cards`).
 * @param residents - `ResidentValues[]` value.
 * @returns `Buffer` result.
 */
function orderPhone(bufs: BoardBuffers, residents: ResidentValues[]): Buffer {
  const want = new Map(
    residents
      .filter(
        (resident): resident is ResidentValues & { recordOffset: number } =>
          resident.recordOffset !== null && resident.recordOffset !== undefined,
      )
      .map((resident) => [resident.directoryCode, resident.recordOffset]),
  );
  const rows = residentRows(bufs).rows.filter(
    (resident): resident is ResidentRow & { recordOffset: number } =>
      resident.recordOffset !== null,
  );
  if (
    rows.length !== want.size ||
    rows.some((resident) => !want.has(resident.directoryCode)) ||
    new Set(want.values()).size !== want.size
  )
    return bufs.phone;
  const slots = rows.map((resident) => resident.recordOffset).sort((a, b) => a - b);
  const order = [...rows].sort(
    (a, b) => (want.get(a.directoryCode) ?? 0) - (want.get(b.directoryCode) ?? 0),
  );
  if (order.every((resident, i) => resident.recordOffset === slots[i])) return bufs.phone;
  const out = Buffer.from(bufs.phone);
  order.forEach((resident, i) =>
    bufs.phone.copy(
      out,
      slots[i] ?? 0,
      resident.recordOffset,
      resident.recordOffset + PHONE_RECORD_SIZE,
    ),
  );
  return out;
}

/**
 * The board files of a working copy: the base files with the values written over them. Steps, in this order:
 * directory code digits; a 10-mode base converted to 255 when the working copy is in 255 mode (the layout is then
 * unchanged); the area-code table (when the layout is unchanged); directory codes removed, entry codes
 * that change cleared (so codes moved or swapped between residents never collide half-way), resident values that
 * differ, codes added (a blank name as the gate's empty slot); the area-code layout and then its table
 * (when the layout changed, i.e. 255 to 10, with every resident's area code pointed at the new table); settings that differ (read-only ones too, from their stored values); the extra bytes;
 * the directory order and middle-entry pointer; the master code, when given (from managed_gates; it isn't in the
 * values tables; else the base's bytes stay); the phone records' positions; cards.bin from its slots.
 *
 * @param base - Base (last-pulled) board buffers.
 * @param working - Decoded working-copy state.
 * @param [options] - Options object.
 * @param [options.masterCode] - 4-digit gate master code.
 * @param [options.opts] - Optional settings.
 * @returns `BoardBuffers` result, in the working copy's area-code mode.
 * @throws HTTP 400 error on invalid input or conflict.
 */
export function buildFiles(
  base: BoardBuffers,
  working: WorkingState,
  { masterCode, ...editOpts }: BuildOptions = {},
): BoardBuffers {
  const reservedAreaSlots = new Set<number>();
  for (const resident of working.residents) {
    if (rawAreaIndexMatches(resident, working.areaCodes, working.areaCodeMode)) {
      reservedAreaSlots.add(resident.rawAreaIndex);
    } else if (resident.areaCode) {
      const idx = working.areaCodes.indexOf(resident.areaCode);
      if (idx >= 0) reservedAreaSlots.add(idx);
    }
  }
  const opts: EditOptions = { ...editOpts, stored: true, reservedAreaSlots };
  let bufs: BoardBuffers = {
    names: Buffer.from(base.names),
    phone: Buffer.from(base.phone),
    cards: Buffer.from(base.cards),
    areaCodeMode: base.areaCodeMode,
  };
  if (working.dirDigits !== namesDirDigits(bufs.names))
    bufs = convertDirDigits(bufs, working.dirDigits);
  // Growing to 255 first lets the edits use the larger table: a full 10-slot base would refuse a new area code.
  if (
    working.areaCodeMode === 255 &&
    namesLayout(bufs.names, bufs.areaCodeMode).areaCodeMode === 10
  ) {
    // Drop removed residents and clear superseded phones before encoding in 255 mode.
    const byCode = new Map(working.residents.map((resident) => [resident.directoryCode, resident]));
    for (const resident of residentValues(bufs)) {
      const target = byCode.get(resident.directoryCode);
      if (!target) {
        bufs = removeDirectoryCode(bufs, resident.directoryCode);
        continue;
      }
      const rawPhone = resident.phone.replace(/-/g, '');
      if (rawPhone && target.phone.replace(/-/g, '') !== rawPhone)
        bufs = applyResidentEdit(bufs, { directoryCode: resident.directoryCode, phone: '' }, opts);
    }
    bufs = convertAreaCodeMode(bufs, 255);
  }
  const sameLayout =
    working.areaCodeMode === namesLayout(bufs.names, bufs.areaCodeMode).areaCodeMode;
  if (sameLayout) {
    bufs = { ...bufs, areaCodeMode: working.areaCodeMode };
    writeAreaCodes(bufs.names, bufs.areaCodeMode, working.areaCodes);
  }
  const want = new Set(working.residents.map((resident) => resident.directoryCode));
  const have = new Map(residentValues(bufs).map((resident) => [resident.directoryCode, resident]));
  for (const code of have.keys()) if (!want.has(code)) bufs = removeDirectoryCode(bufs, code);
  for (const resident of working.residents) {
    const was = have.get(resident.directoryCode);
    const offset =
      was &&
      ((was.entryCode || '') !== (resident.entryCode || '') ||
        was.rawEntryCode !== resident.rawEntryCode)
        ? findPhoneRecord(bufs.phone, resident.directoryCode)
        : null;
    if (offset !== null) bufs.phone.fill(0xff, offset + 6, offset + 8);
  }
  for (const resident of working.residents) {
    const existing = have.get(resident.directoryCode);
    if (existing && differs(existing, resident)) {
      const edit = editOf(resident);
      bufs = applyResidentEdit(bufs, sameLayout ? edit : { ...edit, areaCode: '' }, opts);
    } else if (!sameLayout && existing?.areaCode) {
      // Clear old-table index before shrinking so convertAreaCodeMode never sees >10 stale entries.
      bufs = applyResidentEdit(bufs, { directoryCode: resident.directoryCode, areaCode: '' }, opts);
    }
  }
  for (const resident of working.residents) {
    if (!have.has(resident.directoryCode)) {
      const edit = editOf(resident);
      const next = sameLayout ? edit : { ...edit, areaCode: '' };
      bufs = String(resident.name ?? '').trim()
        ? addEntry(bufs, next, opts)
        : addStoredEntry(bufs, next, opts);
    }
  }
  if (!sameLayout) {
    bufs = convertAreaCodeMode(bufs, working.areaCodeMode);
    writeAreaCodes(bufs.names, bufs.areaCodeMode, working.areaCodes);
    // Point each resident at its reserved slot in working.areaCodes (already written above).
    for (const resident of working.residents)
      if (resident.areaCode)
        bufs = applyResidentEdit(
          bufs,
          { directoryCode: resident.directoryCode, areaCode: resident.areaCode },
          opts,
        );
  }
  for (const resident of working.residents) {
    applyRawAreaIndex(bufs, resident, working.areaCodes, working.areaCodeMode);
    applyRawEntryCode(bufs, resident);
  }
  const names = Buffer.from(bufs.names);
  for (const field of written) {
    const v = working.settings[field.key];
    if (
      v === undefined ||
      v === field.type.decode(names.subarray(field.offset, field.offset + field.type.size))
    )
      continue;
    const encode = field.type.encode;
    if (!encode) continue;
    try {
      encode(v).copy(names, field.offset);
    } catch (err) {
      throw httpError(`${field.name}: ${(err as Error).message}`, 400);
    }
  }
  syncRelay1RangeToMirror(names, base.names);
  const mode = working.areaCodeMode;
  writeExtra(names, mode, working.extra);
  orderDirectory(names, mode, working.residents);
  Buffer.from(working.middlePointer, 'hex').copy(names, NAMES_MIDDLE_POINTER_OFFSET);
  if (masterCode) writeMasterCode(names, masterCode);
  return {
    names,
    phone: orderPhone(
      { names, phone: bufs.phone, cards: bufs.cards, areaCodeMode: mode },
      working.residents,
    ),
    cards: buildCards(base.cards.length, working.cards),
    areaCodeMode: mode,
  };
}

/**
 * The master code at 0x00-0x03, one digit per byte (0 = 0x00, as DoorKing32's send builders write it and its receive
 * check expects).
 *
 * @param names - Raw `names.bin` buffer.
 * @param code - Directory code, HTTP status code, or verification code.
 * @throws HTTP 400 error on invalid input or conflict.
 */
function writeMasterCode(names: Buffer, code: string): void {
  if (!/^\d{4}$/.test(code)) throw httpError('The master code must be 4 digits', 400);
  Buffer.from([...code].map(Number)).copy(names, 0);
}

/**
 * The board files from the values alone, with no stored file: blank files of the recorded sizes (0xFF, spaces where
 * DoorKing32 writes them, the directory code digits), then buildFiles (with the master code, when given) and every
 * written setting. Throws without sizes.
 *
 * @param working - Decoded working-copy state.
 * @param [opts] - Optional settings.
 * @returns `BoardBuffers` result.
 * @throws HTTP 400 error on invalid input or conflict.
 */
export function buildFromValues(working: WorkingState, opts: BuildOptions = {}): BoardBuffers {
  if (!working.sizes) throw new Error('The file sizes are not recorded for this working copy');
  const names = Buffer.alloc(working.sizes.names, 0xff);
  for (const [a, b] of BLANK_SPACES) names.fill(0x20, a, b);
  names[NAMES_DIR_DIGITS_OFFSET] = working.dirDigits;
  const out = buildFiles(
    {
      names,
      phone: Buffer.alloc(working.sizes.phone, 0xff),
      cards: Buffer.alloc(working.sizes.cards, 0xff),
      areaCodeMode: working.areaCodeMode,
    },
    working,
    opts,
  );
  // buildFiles keeps a setting's bytes when they already decode to its value; blank bytes can decode to a value whose
  // own encoding differs (e.g. 0xFF for ''), so each setting is written here in its encoded form.
  for (const field of written) {
    const settingValue = working.settings[field.key];
    const encode = field.type.encode;
    if (settingValue === undefined || !encode) continue;
    try {
      encode(settingValue).copy(out.names, field.offset);
    } catch (err) {
      throw httpError(`${field.name}: ${(err as Error).message}`);
    }
  }
  return out;
}

/**
 * Builds files from their decoded values alone (buildFromValues) and compares them with the files: nothing must be
 * known only from the stored files. masterCode: the gate's (else bytes 0-3 differ).
 *
 * @param files - Map of board filenames to binary buffers.
 * @param [opts] - Optional settings.
 * @returns `RebuildCheck` result.
 */
export function checkRebuild(files: BoardBuffers, opts: BuildOptions = {}): RebuildCheck {
  let out: BoardBuffers;
  try {
    out = buildFromValues(decodeWorking(files), opts);
  } catch (err) {
    return {
      ok: false,
      problems: [{ file: 'all', bytes: 0, offsets: [], error: (err as Error).message }],
    };
  }
  // 0x013-0x014 is a write-only mirror of 0x0B2-0x0B3; real pulls can hold a blank or stale copy.
  if (
    files.names.length >= RELAY1_RANGE_TO_MIRROR + 2 &&
    out.names.length >= RELAY1_RANGE_TO_MIRROR + 2
  ) {
    files.names.copy(
      out.names,
      RELAY1_RANGE_TO_MIRROR,
      RELAY1_RANGE_TO_MIRROR,
      RELAY1_RANGE_TO_MIRROR + 2,
    );
  }
  // Only preserves FF vs 00 in unused "none" masks; buildFiles starts from base bytes, so real writes keep stored bytes.
  keepUnusedMasks(out.names, files.names);
  const problems = labelled(files, out);
  return { ok: !problems.length, problems };
}

/**
 * fileDifferences, with the settings that cover differing names.bin bytes.
 *
 * @param a - First board buffer set to compare.
 * @param b - Second board buffer set to compare.
 * @returns `RoundTripProblem[]` result.
 */
function labelled(a: BoardBuffers, b: BoardBuffers): RoundTripProblem[] {
  return fileDifferences(a, b).map((problem) => {
    const covering =
      problem.file === 'names.bin'
        ? [
            ...new Set(
              differences(a.names, b.names).offsets.flatMap((offset) =>
                GATE_SETTING_FIELDS.filter(
                  (field) => offset >= field.offset && offset < field.offset + field.type.size,
                ).map((field) => field.key),
              ),
            ),
          ]
        : [];
    return { ...problem, ...(covering.length && { settings: covering.slice(0, MAX_OFFSETS) }) };
  });
}

/**
 * A change to a working copy as values, for History and Revert: per resident (directory code), card slot, setting
 * and layout value, [before, after] (null = absent). Only what changed is listed.
 */
export interface ValuesPatch {
  residents?: Record<string, [ResidentValues | null, ResidentValues | null]>;
  cards?: Record<string, [GateCard | null, GateCard | null]>;
  settings?: Record<string, [string | null, string | null]>;
  layout?: Partial<Record<(typeof LAYOUT_KEYS)[number], [unknown, unknown]>>;
}
const LAYOUT_KEYS = [
  'dirDigits',
  'areaCodeMode',
  'areaCodes',
  'middlePointer',
  'extra',
  'sizes',
] as const;

/**
 * JSON with sorted keys, so two values compare equal whatever order their keys were built in.
 *
 * @param value - Input value.
 * @returns `string` result.
 */
const canon = (value: unknown): string =>
  JSON.stringify(value, (_, inner: unknown) => {
    if (inner && typeof inner === 'object' && !Array.isArray(inner)) {
      const obj = inner as Record<string, unknown>;
      return Object.fromEntries(
        Object.keys(obj)
          .sort()
          .map((key) => [key, obj[key]]),
      );
    }
    return inner;
  });
const same = (a: unknown, b: unknown) => canon(a ?? null) === canon(b ?? null);

function diffMap<T>(
  before: Map<string, T>,
  after: Map<string, T>,
  equal: (a: unknown, b: unknown) => boolean = same,
): Record<string, [T | null, T | null]> | undefined {
  const out: Record<string, [T | null, T | null]> = {};
  for (const k of new Set([...before.keys(), ...after.keys()])) {
    const a = before.get(k) ?? null;
    const b = after.get(k) ?? null;
    if (!equal(a, b)) out[k] = [a, b];
  }
  return Object.keys(out).length ? out : undefined;
}
const residentMap = (working: WorkingState) =>
  new Map(working.residents.map((resident) => [resident.directoryCode, resident]));
/**
 * Cards by card number (a repeated number: "<number>#<slot>"), not by slot: tidyBoard re-packs the slots after every
 * edit, so a slot holds different cards over time. Two cards are the same item whatever slot they sit in.
 *
 * @param working - Decoded working-copy state.
 * @returns `Map<string, GateCard>` result.
 */
function cardMap(working: WorkingState): Map<string, GateCard> {
  const cardsByNumber = new Map<string, GateCard>();
  for (const card of working.cards)
    cardsByNumber.set(
      cardsByNumber.has(card.cardNumber) ? `${card.cardNumber}#${card.slot}` : card.cardNumber,
      card,
    );
  return cardsByNumber;
}
const sameCard = (a: unknown, b: unknown) =>
  same(a && { ...(a as GateCard), slot: undefined }, b && { ...(b as GateCard), slot: undefined });
/**
 * Cards with slots that don't collide: each keeps its slot when free (earlier cards first), else takes the first free
 * one. Beyond the end of cards.bin when it is full (building the files then fails).
 *
 * @param cards - Raw `cards.bin` buffer or list of card numbers.
 * @param sizeBytes - `number` value.
 * @returns `GateCard[]` result.
 */
function placeCards(cards: GateCard[], sizeBytes: number): GateCard[] {
  const total = Math.floor(sizeBytes / CARD_RECORD_SIZE);
  const used = new Set<number>();
  const out: GateCard[] = [];
  const moved: GateCard[] = [];
  for (const card of cards) {
    const fits = card.slot >= 0 && card.slot < total && !used.has(card.slot);
    if (fits) used.add(card.slot);
    (fits ? out : moved).push(card);
  }
  let free = 0;
  for (const card of moved) {
    while (used.has(free)) free++;
    used.add(free);
    out.push({ ...card, slot: free });
  }
  return out.sort((a, b) => a.slot - b.slot);
}
const settingMap = (working: WorkingState) => new Map(Object.entries(working.settings));

/**
 * What changed from one working copy to another, or null when nothing did.
 *
 * @param before - State or buffer before the change.
 * @param after - State or buffer after the change.
 * @returns `ValuesPatch | null` result.
 */
export function diffStates(before: WorkingState, after: WorkingState): ValuesPatch | null {
  const layout: ValuesPatch['layout'] = {};
  for (const k of LAYOUT_KEYS) if (!same(before[k], after[k])) layout[k] = [before[k], after[k]];
  const patch: ValuesPatch = {
    residents: diffMap(residentMap(before), residentMap(after)),
    cards: diffMap(cardMap(before), cardMap(after), sameCard),
    settings: diffMap(settingMap(before), settingMap(after)),
    ...(Object.keys(layout).length && { layout }),
  };
  for (const k of Object.keys(patch) as (keyof ValuesPatch)[])
    if (patch[k] === undefined) delete patch[k];
  return Object.keys(patch).length ? patch : null;
}

// Undoes a values patch on the current working copy; returns null if a later change touched any changed entry.
export function undoValues(current: WorkingState, patch: ValuesPatch): WorkingState | null {
  const undo = <T>(
    now: Map<string, T>,
    changes: Record<string, [T | null, T | null]> = {},
    equal = same,
  ): Map<string, T> | null => {
    const out = new Map(now);
    for (const [k, [before, after]] of Object.entries(changes)) {
      if (!equal(now.get(k) ?? null, after)) return null;
      if (before === null) {
        out.delete(k);
        continue;
      }
      out.set(k, before);
    }
    return out;
  };
  const res = undo(residentMap(current), patch.residents);
  const cards = undo(cardMap(current), patch.cards, sameCard);
  const settings = undo(settingMap(current), patch.settings);
  if (!res || !cards || !settings) return null;
  const out: WorkingState = {
    ...current,
    residents: [...res.values()].sort((a, b) => a.directoryCode.localeCompare(b.directoryCode)),
    cards: placeCards([...cards.values()], current.sizes?.cards ?? Infinity),
    settings: Object.fromEntries(settings),
  };
  for (const [k, [before, after]] of Object.entries(patch.layout || {}) as [
    (typeof LAYOUT_KEYS)[number],
    [unknown, unknown],
  ][]) {
    if (!same(current[k], after)) return null;
    Object.assign(out, { [k]: before });
  }
  return out;
}

/**
 * Rebasing unsent changes onto a newer pull. A conflict: an item both the gate and the working copy changed
 * differently since the old base (resident by directory code, card by card number, setting by key). The working copy keeps
 * its value until someone chooses Keep mine or Take the gate's.
 */
export type ConflictKind = 'resident' | 'card' | 'setting';
export interface Conflict {
  kind: ConflictKind;
  key: string;
  label: string;
}
/** One unsent change to put back: the item's value (null = removed). */
export interface ItemChange {
  kind: ConflictKind;
  key: string;
  label: string;
  value: ResidentValues | GateCard | string | null;
}
/** Redacted secret channel fed into `rebasePlan` from encrypted `gate_working_secrets` (never stored in `gate_settings` or `ValuesPatch`). */
export interface SecretRebaseChannel {
  mine?: Record<string, string> | null;
  gate?: Record<string, string> | null;
  sent?: Record<string, string> | null;
  oldSent?: Record<string, string> | null;
}
export interface SecretNotKept {
  kind: 'setting';
  key: string;
  label: string;
  error: string;
}
export interface RebasePlan {
  gate: WorkingState;
  changes: ItemChange[];
  conflicts: Conflict[];
  fromGate: number;
  layoutChanged: boolean;
  carriedSecrets: Record<string, string> | null;
  secretNotKept: SecretNotKept[];
}

const SLOT_META_KEYS = [
  'rawAreaIndex',
  'rawEntryCode',
  'rawDevicePhone',
  'slotIndex',
  'dirCodeByte',
  'deviceOnly',
  'devType',
  'deviceNumber',
  'timeZones',
  'relayMode',
] as const;
const residentKey = (resident: ResidentValues | null): Record<string, unknown> | null => {
  if (!resident) return null;
  const out: Record<string, unknown> = Object.fromEntries(
    ([...VALUE_FIELDS, 'directoryCode'] as const).map((key) => [key, resident[key]]),
  );
  for (const key of SLOT_META_KEYS) {
    const val = resident[key];
    if (val !== undefined && val !== false && val !== '') out[key] = val;
  }
  return out;
};
/**
 * Whether two values of an item are the same (residents compare values, not where they sit in the files).
 *
 * @param kind - Item or operation kind.
 * @param a - First value to compare.
 * @param b - Second value to compare.
 * @returns True when the condition holds.
 */
export function sameItem(kind: ConflictKind, a: unknown, b: unknown): boolean {
  if (kind === 'card') return sameCard(a, b);
  return kind === 'resident'
    ? same(residentKey(a as ResidentValues | null), residentKey(b as ResidentValues | null))
    : same(a, b);
}
/**
 * The items of a working copy by kind and key (only editable settings: read-only ones always come from the gate).
 *
 * @param working - Decoded working-copy state.
 * @returns `Record<ConflictKind, Map<string, ResidentValues | GateCard | string>>` result.
 */
export function itemsOf(
  working: WorkingState,
  systemFamily: SystemFamily,
): Record<ConflictKind, Map<string, ResidentValues | GateCard | string>> {
  const editable = getFamilyAdapter(systemFamily).settings.editableKeys;
  return {
    resident: residentMap(working),
    card: cardMap(working),
    setting: new Map(Object.entries(working.settings).filter(([k]) => editable.has(k))),
  };
}
function itemLabel(
  kind: ConflictKind,
  key: string,
  systemFamily: SystemFamily,
  ...values: unknown[]
): string {
  if (kind === 'card') return `Card ${key.split('#')[0]}`;
  if (kind === 'setting') {
    return getFamilyAdapter(systemFamily).settings.settingMetadataByKey(key)?.name || key;
  }
  const name = values
    .map((value) => (value as ResidentValues | null)?.name)
    .find((given) => given && given.trim());
  return `Directory code ${key}${name ? ` (${name})` : ''}`;
}

/**
 * Reconciles pending write-only secrets as a redacted channel (never enters `plan.changes`, `gate_settings`, or
 * `ValuesPatch` history). Read-back of `0x0042` remains conservatively write-only pending 1812 hardware verification.
 */
function rebaseSecrets(
  systemFamily: SystemFamily,
  channel: SecretRebaseChannel | undefined,
): { carriedSecrets: Record<string, string> | null; secretNotKept: SecretNotKept[] } {
  if (!channel) return { carriedSecrets: null, secretNotKept: [] };
  const mine = channel.mine ?? {};
  const gate = channel.gate ?? {};
  const sent = channel.sent ?? {};
  const oldSent = channel.oldSent ?? {};
  const carried: Record<string, string> = {};
  const secretNotKept: SecretNotKept[] = [];
  for (const key of new Set([...Object.keys(mine), ...Object.keys(sent)])) {
    const yours = mine[key];
    const theirs = gate[key];
    if (theirs === yours) continue;
    if (theirs !== undefined && theirs !== sent[key]) {
      secretNotKept.push({
        kind: 'setting',
        key,
        label: itemLabel('setting', key, systemFamily),
        error: 'secret changed at the gate',
      });
      continue;
    }
    const next = yours ?? oldSent[key];
    if (next !== undefined) carried[key] = next;
  }
  return { carriedSecrets: Object.keys(carried).length ? carried : null, secretNotKept };
}

/**
 * Works out how to put the unsent changes (oldBase -> mine) on top of a newer pull (gate). Per item: unchanged in the
 * working copy -> the gate's; changed only in the working copy, or both to the same -> the working copy's; changed
 * differently on both -> a conflict, keeping the working copy's. Earlier conflicts stay while their item still
 * differs from the gate. layoutChanged: the directory code digits or area-code mode changed on either side, so the
 * changes can't be put back item by item (the caller takes the gate's version). With keepLayout, a working copy whose
 * digits or mode changed is not a layout change: its items are compared by value and the plan's gate carries the
 * working copy's layout values, so that conversion stays unsent (the gate's layout must still be oldBase's).
 *
 * @param oldBase - `WorkingState` value.
 * @param mine - `WorkingState` value.
 * @param gate - Resolved managed gate record with role and DKS credentials.
 * @param [earlier] - `Conflict[]` value.
 * @param [options] - keepLayout: keep a layout the working copy changed (see above).
 * @returns `RebasePlan` result.
 */
export function rebasePlan(
  oldBase: WorkingState,
  mine: WorkingState,
  gate: WorkingState,
  systemFamily: SystemFamily,
  earlier: Conflict[] = [],
  { keepLayout = false, secrets }: { keepLayout?: boolean; secrets?: SecretRebaseChannel } = {},
): RebasePlan {
  const mineMoved =
    oldBase.dirDigits !== mine.dirDigits || oldBase.areaCodeMode !== mine.areaCodeMode;
  const layoutChanged =
    oldBase.dirDigits !== gate.dirDigits ||
    oldBase.areaCodeMode !== gate.areaCodeMode ||
    (mineMoved && !keepLayout);
  const start =
    mineMoved && !layoutChanged
      ? { ...gate, ...Object.fromEntries(LAYOUT_KEYS.map((key) => [key, mine[key]])) }
      : gate;
  const secretResult = rebaseSecrets(systemFamily, secrets);
  const plan: RebasePlan = {
    gate: start,
    changes: [],
    conflicts: [],
    fromGate: 0,
    layoutChanged,
    ...secretResult,
  };
  if (layoutChanged) return plan;
  const [baseItems, mineItems, gateItems] = [
    itemsOf(oldBase, systemFamily),
    itemsOf(mine, systemFamily),
    itemsOf(gate, systemFamily),
  ];
  for (const kind of ['resident', 'card', 'setting'] as const) {
    for (const key of new Set([
      ...baseItems[kind].keys(),
      ...mineItems[kind].keys(),
      ...gateItems[kind].keys(),
    ])) {
      const [was, yours, theirs] = [
        baseItems[kind].get(key) ?? null,
        mineItems[kind].get(key) ?? null,
        gateItems[kind].get(key) ?? null,
      ];
      if (sameItem(kind, yours, was)) {
        if (!sameItem(kind, theirs, was)) plan.fromGate++;
        continue;
      }
      if (sameItem(kind, yours, theirs)) continue;
      const label = itemLabel(kind, key, systemFamily, yours, theirs, was);
      plan.changes.push({ kind, key, label, value: yours });
      const conflicted =
        !sameItem(kind, theirs, was) ||
        earlier.some((conflict) => conflict.kind === kind && conflict.key === key);
      if (conflicted) plan.conflicts.push({ kind, key, label });
    }
  }
  return plan;
}

/**
 * A working copy with one item set (null removes it). A resident keeps the gate's place in the files when it has one;
 * a card keeps its slot when free, else takes the first free one.
 *
 * @param working - Decoded working-copy state.
 * @param kind - Item or operation kind.
 * @param key - Lookup key, API key, or setting key.
 * @param value - Input value.
 * @returns `WorkingState` result.
 */
export function withItem(
  working: WorkingState,
  kind: ConflictKind,
  key: string,
  value: ResidentValues | GateCard | string | null,
): WorkingState {
  if (kind === 'setting')
    return { ...working, settings: { ...working.settings, [key]: value as string } };
  if (kind === 'card') {
    const cards = cardMap(working);
    cards.delete(key);
    return {
      ...working,
      cards: placeCards(
        value ? [...cards.values(), value as GateCard] : [...cards.values()],
        working.sizes?.cards ?? Infinity,
      ),
    };
  }
  const at = working.residents.find((resident) => resident.directoryCode === key);
  const rest = working.residents.filter((resident) => resident.directoryCode !== key);
  if (!value) return { ...working, residents: rest };
  const resident = {
    ...(value as ResidentValues),
    entryOffset: at?.entryOffset,
    recordOffset: at?.recordOffset,
  };
  return {
    ...working,
    residents: [...rest, resident].sort((a, b) => a.directoryCode.localeCompare(b.directoryCode)),
  };
}

const FIELD_LABELS: Record<string, string> = {
  ...RESIDENT_FIELD_LABELS,
  securityLevel: 'Security level',
  cardNumber: 'Card',
  directoryCode: 'Directory code',
  slotIndex: 'Slot',
  dirCodeByte: 'Directory byte',
  deviceOnly: 'Device only',
  devType: 'Device type',
  deviceNumber: 'Device number',
  timeZones: 'Time zones',
  relayMode: 'Relay mode',
};
/**
 * How the gate's and the working copy's values of a conflicted item differ, in words: { gate, mine }.
 *
 * @param kind - Item or operation kind.
 * @param gate - Resolved managed gate record with role and DKS credentials.
 * @param mine - `unknown` value.
 * @returns `{ gate: string; mine: string }` result.
 */
export function describeConflict(
  kind: ConflictKind,
  gate: unknown,
  mine: unknown,
): { gate: string; mine: string } {
  if (gate === null || gate === undefined || mine === null || mine === undefined) {
    const what = (value: unknown) =>
      kind === 'setting'
        ? `"${toText(value)}"`
        : kind === 'card'
          ? `card ${(value as GateCard).cardNumber}`
          : (value as ResidentValues).name || '(empty slot)';
    return {
      gate: gate === null || gate === undefined ? 'removed' : what(gate),
      mine: mine === null || mine === undefined ? 'removed' : what(mine),
    };
  }
  if (kind === 'setting') return { gate: `"${toText(gate)}"`, mine: `"${toText(mine)}"` };
  const [theirs, yours] = [gate as Record<string, unknown>, mine as Record<string, unknown>];
  const fields = Object.keys(FIELD_LABELS).filter(
    (key) => (key in theirs || key in yours) && !same(theirs[key], yours[key]),
  );
  const text = (value: Record<string, unknown>) => {
    const parts = fields.map((key) => `${FIELD_LABELS[key]} ${JSON.stringify(value[key] ?? '')}`);
    const areaA = theirs.rawAreaIndex === '' ? undefined : theirs.rawAreaIndex;
    const areaB = yours.rawAreaIndex === '' ? undefined : yours.rawAreaIndex;
    if (!same(areaA, areaB)) {
      parts.push(
        typeof value.rawAreaIndex === 'number'
          ? `area code slot #${value.rawAreaIndex}`
          : 'default',
      );
    }
    if (!same(theirs.rawEntryCode || undefined, yours.rawEntryCode || undefined))
      parts.push(value.rawEntryCode ? 'stored entry code bytes' : 'standard');
    if (!same(theirs.rawDevicePhone || undefined, yours.rawDevicePhone || undefined))
      parts.push(value.rawDevicePhone ? 'stored device phone bytes' : 'none');
    return parts.join(', ');
  };
  return { gate: text(theirs), mine: text(yours) };
}

/**
 * Offsets (hex) where two buffers differ, and how many.
 *
 * @param a - First buffer to compare.
 * @param b - Second buffer to compare.
 * @returns `{ bytes: number; offsets: number[] }` result.
 */
function differences(a: Buffer, b: Buffer): { bytes: number; offsets: number[] } {
  if (a.length !== b.length) return { bytes: Math.max(a.length, b.length), offsets: [] };
  const offsets: number[] = [];
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) offsets.push(i);
  return { bytes: offsets.length, offsets };
}
const hex = (value: number) => `0x${value.toString(16)}`;

/**
 * Where two sets of files differ: [{ file, bytes, offsets }] (empty when they're the same).
 *
 * @param a - First board buffer set to compare.
 * @param b - Second board buffer set to compare.
 * @returns `RoundTripProblem[]` result.
 */
export function fileDifferences(
  a: Omit<BoardBuffers, 'areaCodeMode'>,
  b: Omit<BoardBuffers, 'areaCodeMode'>,
): RoundTripProblem[] {
  return (['names', 'phone', 'cards'] as const)
    .map((fileName) => ({ fileName, diff: differences(a[fileName], b[fileName]) }))
    .filter(({ diff }) => diff.bytes)
    .map(({ fileName, diff }) => ({
      file: `${fileName}.bin`,
      bytes: diff.bytes,
      offsets: diff.offsets.slice(0, MAX_OFFSETS).map(hex),
    }));
}

/**
 * Writes every decoded value back over scrambled decoded bytes and compares the result with the pull.
 * carried: settings the app only reads (kept as pulled).
 *
 * @param pulled - `BoardBuffers` value.
 * @param [opts] - Optional settings.
 * @returns `RoundTrip` result.
 */
export function checkRoundTrip(pulled: BoardBuffers, opts: EditOptions = {}): RoundTrip {
  const problems: RoundTripProblem[] = [];
  const names = Buffer.from(pulled.names);
  const phone = Buffer.from(pulled.phone);

  /** Settings the files are built from (read-only ones too), then the extra bytes. */
  const values = new Map(
    decodeGateSettings(pulled.names).map((setting) => [setting.key, setting.value]),
  );
  for (const field of written) names.fill(SCRAMBLE, field.offset, field.offset + field.type.size);
  for (const field of written) {
    const encode = field.type.encode;
    const val = values.get(field.key);
    if (!encode || val === undefined) continue;
    try {
      encode(val).copy(names, field.offset);
    } catch (err) {
      problems.push({
        file: 'names.bin',
        bytes: field.type.size,
        offsets: [hex(field.offset)],
        settings: [field.key],
        error: (err as Error).message,
      });
    }
  }
  // Only preserves FF vs 00 in unused "none" masks; wrong nonzero masks still fail checkRoundTrip.
  keepUnusedMasks(names, pulled.names);
  const extra = extraBytes(pulled.names, pulled.areaCodeMode);
  for (const [off, bytes] of Object.entries(extra))
    names.fill(SCRAMBLE, parseInt(off, 16), parseInt(off, 16) + bytes.length / 2);
  writeExtra(names, pulled.areaCodeMode, extra);

  /** Residents: name and flag bits (vendor, shown) in names.bin, bytes 2-9 of each phone record. */
  const placed = residentValues(pulled).filter(
    (resident): resident is ResidentValues & { entryOffset: number; recordOffset: number } =>
      resident.entryOffset !== null && resident.recordOffset !== null,
  );
  for (const resident of placed) {
    names.fill(SCRAMBLE, resident.entryOffset, resident.entryOffset + 15);
    names[resident.entryOffset + 15] = (names[resident.entryOffset + 15] ?? 0) ^ 0x21;
    phone.fill(SCRAMBLE, resident.recordOffset + 2, resident.recordOffset + 10);
  }
  const { areaCodeMode: pulledMode, areaCodes: pulledAreaCodes } = parseNamesBin(
    pulled.names,
    pulled.areaCodeMode,
  );
  let bufs: BoardBuffers = { names, phone, cards: pulled.cards, areaCodeMode: pulled.areaCodeMode };
  for (const resident of placed) {
    try {
      bufs = applyResidentEdit(bufs, editOf(resident), { ...opts, stored: true });
      applyRawAreaIndex(bufs, resident, pulledAreaCodes, pulledMode);
      applyRawEntryCode(bufs, resident);
    } catch (err) {
      problems.push({
        file: 'phone.bin',
        bytes: 0,
        offsets: [hex(resident.recordOffset)],
        error: `Directory code ${resident.directoryCode}: ${(err as Error).message}`,
      });
    }
  }

  // The middle-entry pointer (0xF8-0xFA) follows the directory; edits only recompute it when the directory changes
  // (withPointer in residents-edit.ts), so with the area-code table and directory rebuilt exactly the pulled
  // pointer is kept.
  if (pulled.names.subarray(DIRECTORY_REGION).equals(bufs.names.subarray(DIRECTORY_REGION))) {
    pulled.names.copy(
      bufs.names,
      NAMES_MIDDLE_POINTER_OFFSET,
      NAMES_MIDDLE_POINTER_OFFSET,
      NAMES_MIDDLE_POINTER_OFFSET + 3,
    );
  }

  /** Cards: built from their slots. */
  const out: BoardBuffers = {
    names: bufs.names,
    phone: bufs.phone,
    cards: buildCards(pulled.cards.length, cardSlots(pulled.cards)),
    areaCodeMode: pulled.areaCodeMode,
  };
  problems.push(...labelled(pulled, out));
  const carried = GATE_SETTING_FIELDS.filter((field) => !written.includes(field)).map(
    (field) => field.key,
  );
  return { ok: !problems.length, problems, carried };
}

/**
 * Records the round-trip check and the rebuild-from-values check (checkRebuild; opts.masterCode: the gate's) of a
 * pull in gate_state. Returns both.
 *
 * @param store - Database store handle.
 * @param phone - Gate system phone number (digits or formatted).
 * @param pulled - `BoardBuffers` value.
 * @param pulledAt - Timestamp of the last pull, or `null`.
 * @param [opts] - Optional settings.
 * @returns Promise resolving to `RoundTrip & { rebuild: RebuildCheck }`.
 */
export async function checkPull(
  store: Store,
  phone: string,
  pulled: BoardBuffers,
  pulledAt: Date,
  opts: BuildOptions = {},
): Promise<RoundTrip & { rebuild: RebuildCheck }> {
  const { masterCode, ...editOpts } = opts;
  return recordPullCheck(
    store,
    phone,
    pulledAt,
    checkRoundTrip(pulled, editOpts),
    checkRebuild(pulled, { ...editOpts, masterCode }),
  );
}

const settingRows = (
  settings: Record<string, string>,
  settingMeta?: (key: string) => { grp: string; name: string } | undefined,
): string => {
  const lookup =
    settingMeta ??
    ((key: string) => getFamilyAdapter('series30').settings.settingMetadataByKey(key));
  return JSON.stringify(
    Object.entries(settings).map(([key, value]) => {
      const meta = lookup(key);
      return { key, grp: meta?.grp ?? 'Settings', name: meta?.name ?? key, value };
    }),
  );
};

/**
 * Records a pre-computed round-trip and rebuild check result for a pull in `gate_state`.
 * Used by family-aware callers (`web/jobs.ts`) that run `adapter.directory.checkRoundTrip` / `checkRebuild`.
 */
export async function recordPullCheck(
  store: Store,
  phone: string,
  pulledAt: Date,
  check: RoundTrip,
  rebuild: RebuildCheck,
): Promise<RoundTrip & { rebuild: RebuildCheck }> {
  await run(
    store,
    `INSERT INTO gate_state (phone, pulled_at, checked_at, round_trip_ok, problems, rebuild_ok, rebuild_problems)
    VALUES ($1, $2, $3, $4, $5, $6, $7)
    ON CONFLICT (phone) DO UPDATE SET pulled_at = excluded.pulled_at, checked_at = excluded.checked_at,
    round_trip_ok = excluded.round_trip_ok, problems = excluded.problems, rebuild_ok = excluded.rebuild_ok,
    rebuild_problems = excluded.rebuild_problems`,
    [
      phoneDigits(phone),
      pulledAt.toISOString(),
      new Date().toISOString(),
      check.ok,
      JSON.stringify(check.problems),
      rebuild.ok,
      JSON.stringify(rebuild.problems),
    ],
  );
  return { ...check, rebuild };
}

function pickSlotMeta(src: Partial<ResidentSlotMeta> | null | undefined): ResidentSlotMeta | null {
  if (!src) return null;
  const out: Record<string, unknown> = {};
  for (const key of SLOT_META_KEYS) {
    const val = src[key];
    if (val !== undefined && val !== false && val !== '') out[key] = val;
  }
  return Object.keys(out).length ? out : null;
}

/**
 * Saves the working copy's values (replacing the gate's earlier rows). baseOk: the base passed the round-trip check.
 *
 * @param store - Database store handle.
 * @param phone - Gate system phone number (digits or formatted).
 * @param working - Decoded working-copy state.
 * @param options - Options object.
 * @param options.baseOk - The base passed the round-trip check.
 * @param [options.savedAt] - Saved at.
 * @param [options.settingMeta] - Optional per-family setting metadata lookup for `gate_settings` rows.
 */
export async function saveWorkingState(
  store: Store,
  phone: string,
  working: WorkingState,
  {
    baseOk,
    savedAt = new Date(),
    settingMeta,
  }: {
    baseOk: boolean;
    savedAt?: Date;
    settingMeta?: (key: string) => { grp: string; name: string } | undefined;
  },
): Promise<void> {
  const phoneKey = phoneDigits(phone);
  await transaction(store, async (tx) => {
    // Serialize directory replacement against invite creation/accept on this gate.
    await one(tx, 'SELECT phone FROM managed_gates WHERE phone = $1 FOR UPDATE', [phoneKey]);
    for (const table of ['gate_residents', 'gate_cards', 'gate_settings'])
      await run(tx, `DELETE FROM ${table} WHERE phone = $1`, [phoneKey]);
    await run(
      tx,
      `INSERT INTO gate_residents (phone, seq, directory_code, type, name, hidden, area_code, phone_number, entry_code,
      security_level, floor, elevator_ref, entry_offset, record_offset, slot_meta)
      SELECT $1, seq, directory_code, type, name, hidden, area_code, phone_number, entry_code, security_level, floor, elevator_ref,
        entry_offset, record_offset, slot_meta
      FROM jsonb_to_recordset($2) AS t(seq int, directory_code text, type text, name text, hidden boolean, area_code text,
        phone_number text, entry_code text, security_level int, floor int, elevator_ref int, entry_offset int, record_offset int,
        slot_meta jsonb)`,
      [
        phoneKey,
        JSON.stringify(
          working.residents.map((resident, i) => ({
            seq: i + 1,
            directory_code: resident.directoryCode,
            type: resident.type,
            name: resident.name,
            hidden: resident.hidden,
            area_code: resident.areaCode,
            phone_number: resident.phone,
            entry_code: resident.entryCode,
            security_level: resident.securityLevel === '' ? null : resident.securityLevel,
            floor: resident.floor === '' ? null : resident.floor,
            elevator_ref: resident.elevatorRef === '' ? null : resident.elevatorRef,
            entry_offset: resident.entryOffset ?? null,
            record_offset: resident.recordOffset ?? null,
            slot_meta: pickSlotMeta(resident),
          })),
        ),
      ],
    );
    await run(
      tx,
      `INSERT INTO gate_cards (phone, slot, card_number, directory_code, raw_code)
      SELECT $1, slot, card_number, directory_code, raw_code
      FROM jsonb_to_recordset($2) AS t(slot int, card_number text, directory_code text, raw_code text)`,
      [
        phoneKey,
        JSON.stringify(
          working.cards.map((card) => ({
            slot: card.slot,
            card_number: card.cardNumber,
            directory_code: card.directoryCode,
            raw_code: card.rawCode ?? null,
          })),
        ),
      ],
    );
    await run(
      tx,
      `INSERT INTO gate_settings (phone, key, grp, name, value)
      SELECT $1, key, grp, name, value FROM jsonb_to_recordset($2) AS t(key text, grp text, name text, value text)`,
      [phoneKey, settingRows(working.settings, settingMeta)],
    );
    await run(
      tx,
      `INSERT INTO gate_working (phone, dir_digits, area_code_mode, area_codes, middle_pointer, base_ok, saved_at, extra, sizes)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
      ON CONFLICT (phone) DO UPDATE SET dir_digits = excluded.dir_digits, area_code_mode = excluded.area_code_mode,
      area_codes = excluded.area_codes, middle_pointer = excluded.middle_pointer, base_ok = excluded.base_ok, saved_at = excluded.saved_at,
      extra = excluded.extra, sizes = excluded.sizes`,
      [
        phoneKey,
        working.dirDigits,
        working.areaCodeMode,
        JSON.stringify(working.areaCodes),
        working.middlePointer,
        baseOk,
        savedAt.toISOString(),
        working.extra ? JSON.stringify(working.extra) : null,
        working.sizes ? JSON.stringify(working.sizes) : null,
      ],
    );
    await run(
      tx,
      `UPDATE gate_share_invites
       SET status = 'revoked', responded_at = now()
       WHERE phone = $1
         AND status = 'pending'
         AND portal_code IS NOT NULL
         AND NOT EXISTS (
           SELECT 1 FROM gate_residents gr
           WHERE gr.phone = $1
             AND COALESCE(NULLIF(ltrim(regexp_replace(gr.directory_code, '[^0-9]', '', 'g'), '0'), ''), '0')
               = COALESCE(NULLIF(ltrim(regexp_replace(gate_share_invites.portal_code, '[^0-9]', '', 'g'), '0'), ''), '0')
         )`,
      [phoneKey],
    );
  });
}

interface ResidentSlotMeta {
  rawAreaIndex?: number;
  rawEntryCode?: string;
  rawDevicePhone?: string;
  slotIndex?: number;
  dirCodeByte?: number;
  deviceOnly?: boolean;
  devType?: ResidentValues['devType'];
  deviceNumber?: string;
  timeZones?: number[];
  relayMode?: ResidentValues['relayMode'];
}

interface ResidentDbRow {
  directory_code: string;
  type: 'Resident' | 'Vendor' | 'Device';
  name: string;
  hidden: boolean;
  area_code: string;
  phone_number: string;
  entry_code: string;
  security_level: number | null;
  floor: number | null;
  elevator_ref: number | null;
  entry_offset: number | null;
  record_offset: number | null;
  slot_meta: ResidentSlotMeta | null;
}

/** The working copy's values, { baseOk, savedAt, conflicts }, or null when there is none. */
interface GateWorkingRow {
  dir_digits: number;
  area_code_mode: number;
  area_codes: (string | null)[];
  middle_pointer: string;
  base_ok: boolean;
  saved_at: string;
  extra: Record<string, string> | null;
  sizes: WorkingState['sizes'] | null;
  conflicts: Conflict[];
  system_family: SystemFamily | null;
}
interface LoadedWorkingState {
  state: WorkingState;
  baseOk: boolean;
  savedAt: Date;
  conflicts: Conflict[];
}

interface CardDbRow {
  slot: number;
  card_number: string;
  directory_code: string | null;
  raw_code: string | null;
}

/**
 * Reads one resident's current working-copy entry code (`null` when missing or unreadable).
 */
export async function getResidentWorkingEntryCode(
  store: Store,
  phone: string,
  directoryCode: string,
): Promise<string | null> {
  const row = await one<{ entry_code: string }>(
    store,
    `SELECT entry_code
     FROM gate_residents
     WHERE phone = $1
       AND type = 'Resident'
       AND COALESCE(NULLIF(ltrim(directory_code, '0'), ''), '0') = COALESCE(NULLIF(ltrim($2, '0'), ''), '0')
     ORDER BY seq
     LIMIT 1`,
    [phoneDigits(phone), directoryCode],
  );
  return row ? row.entry_code : null;
}

export async function loadWorkingState(
  store: Store,
  phone: string,
): Promise<LoadedWorkingState | null> {
  const phoneKey = phoneDigits(phone);
  const head = await one<GateWorkingRow>(
    store,
    `SELECT w.dir_digits, w.area_code_mode, w.area_codes, w.middle_pointer, w.base_ok, w.saved_at, w.extra, w.sizes, w.conflicts, g.system_family
     FROM gate_working w
     JOIN managed_gates g ON g.phone = w.phone
     WHERE w.phone = $1`,
    [phoneKey],
  );
  if (!head) return null;
  if (!head.system_family) throw new Error(`Missing system_family for gate ${phoneKey}`);
  const res = await all<ResidentDbRow>(
    store,
    'SELECT * FROM gate_residents WHERE phone = $1 ORDER BY seq',
    [phoneKey],
  );
  const cards = await all<CardDbRow>(
    store,
    'SELECT slot, card_number, directory_code, raw_code FROM gate_cards WHERE phone = $1 ORDER BY slot',
    [phoneKey],
  );
  const settings = await all<{ key: string; value: string }>(
    store,
    'SELECT key, value FROM gate_settings WHERE phone = $1',
    [phoneKey],
  );
  return {
    baseOk: head.base_ok,
    savedAt: new Date(head.saved_at),
    conflicts: head.conflicts,
    state: {
      systemFamily: head.system_family,
      dirDigits: head.dir_digits,
      areaCodeMode: head.area_code_mode === 10 ? 10 : 255,
      areaCodes: head.area_codes,
      middlePointer: head.middle_pointer,
      residents: res.map((row) => ({
        directoryCode: row.directory_code,
        type: row.type,
        name: row.name,
        hidden: row.hidden,
        areaCode: row.area_code,
        phone: row.phone_number,
        entryCode: row.entry_code,
        securityLevel: row.security_level ?? '',
        floor: row.floor ?? '',
        elevatorRef: row.elevator_ref ?? '',
        entryOffset: row.entry_offset,
        recordOffset: row.record_offset,
        ...(pickSlotMeta(row.slot_meta) ?? {}),
      })),
      cards: cards.map((card) => ({
        slot: card.slot,
        cardNumber: card.card_number,
        directoryCode: card.directory_code,
        ...(card.raw_code && { rawCode: card.raw_code }),
      })),
      settings: Object.fromEntries(settings.map((setting) => [setting.key, setting.value])),
      ...(head.extra && { extra: head.extra }),
      ...(head.sizes && { sizes: head.sizes }),
    },
  };
}

/** Reads the working copy's configured directory-code digit count without rebuilding binary board files. */
export async function workingDirDigits(store: Store, phone: string): Promise<number | null> {
  const row = await one<{ dir_digits: number }>(
    store,
    'SELECT dir_digits FROM gate_working WHERE phone = $1',
    [phoneDigits(phone)],
  );
  return row ? row.dir_digits : null;
}

export interface ResidentCredentials {
  directoryCode: string;
  name: string;
  entryCode: string;
  cards: string[];
}

/**
 * Lightweight single-resident lookup of directory code, display name, entry code, and assigned card numbers.
 * Avoids loading all working-copy rows when verifying a single unit's credentials or snapshot ownership.
 */
export async function getResidentCredentials(
  store: Store,
  phone: string,
  directoryCode: string,
): Promise<ResidentCredentials | null> {
  const key = noteKey(directoryCode);
  if (!key) return null;
  const phoneKey = phoneDigits(phone);
  const row = await one<{ directory_code: string; name: string; entry_code: string }>(
    store,
    `SELECT directory_code, name, entry_code FROM gate_residents
      WHERE phone = $1
        AND (directory_code = $2
          OR COALESCE(NULLIF(ltrim(regexp_replace(directory_code, '[^0-9]', '', 'g'), '0'), ''), '0') = $3)
      ORDER BY seq LIMIT 1`,
    [phoneKey, directoryCode.trim(), key],
  );
  if (!row) return null;
  const cards = await all<{ card_number: string }>(
    store,
    'SELECT card_number FROM gate_cards WHERE phone = $1 AND directory_code = $2 ORDER BY slot',
    [phoneKey, row.directory_code],
  );
  return {
    directoryCode: row.directory_code,
    name: row.name,
    entryCode: row.entry_code,
    cards: cards.map((c) => c.card_number),
  };
}

/**
 * Replaces the working copy's list of conflicts (saving values leaves it as it is).
 *
 * @param store - Database store handle.
 * @param phone - Gate system phone number (digits or formatted).
 * @param conflicts - `Conflict[]` value.
 */
export async function setConflicts(
  store: Store,
  phone: string,
  conflicts: Conflict[],
): Promise<void> {
  await run(store, 'UPDATE gate_working SET conflicts = $2 WHERE phone = $1', [
    phoneDigits(phone),
    JSON.stringify(conflicts),
  ]);
}

/**
 * Removes the working copy's values.
 *
 * @param store - Database store handle.
 * @param phone - Gate system phone number (digits or formatted).
 */
export async function deleteWorkingState(store: Store, phone: string): Promise<void> {
  const phoneKey = phoneDigits(phone);
  await transaction(store, async (tx) => {
    for (const table of ['gate_residents', 'gate_cards', 'gate_settings', 'gate_working'])
      await run(tx, `DELETE FROM ${table} WHERE phone = $1`, [phoneKey]);
  });
}
