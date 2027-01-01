/**
 * @module src/residents-edit
 *
 * Applies resident/vendor edits to the working-copy board buffers (names.bin, phone.bin, cards.bin).
 * Pure: takes and returns Buffers, never touches the gate. Field encodings were all confirmed by
 * isolated before/after gate pulls (see board-files.ts and the decode scoreboard):
 *   names entry (20 bytes): name 0-14 (15, space padded), flag 15 (bit0=vendor, bit5=shown),
 *     directory code 16-19 (right-justified, space padded; 1-4 digits per names.bin 0x40, see namesDirDigits).
 *   phone record (10 bytes): dir code 0-1 (BCD), area-code index + 7-digit local number 2-5 (layout
 *     depends on the area-code mode, see readPhoneFields), entry code 6-7 (BCD),
 *     byte 8 = bits0-4 security | bits5-7 elevator-1, floor 9 (0xFF = unset).
 *   cards record (4 bytes): card number 0-1 (BE), dir code 2-3 (BCD).
 * names.bin and phone.bin layouts follow the area-code mode (255 or 10) that the buffers carry (see namesLayout).
 */

import {
  allFF,
  bcd,
  CARD_RECORD_SIZE,
  MASS_ENABLE,
  MAX_CARD_NUMBER,
  MIN_CARD_NUMBER,
  forEachCardRecord,
  forEachPhoneRecord,
  NAMES_DIR_DIGITS_OFFSET,
  NAMES_ENTRY_SIZE,
  NAMES_LAYOUTS,
  NAMES_MIDDLE_POINTER_OFFSET,
  namesDirDigits,
  namesEntryCode,
  namesLayout,
  namesToWire,
  PHONE_RECORD_SIZE,
  readPhoneFields,
  residentRows,
  writePhoneFields,
} from './board-files.ts';
import { MEMORY_CHIPS_OFFSET } from './board-offsets.ts';
import { GATE_SETTING_FIELDS } from './gate-settings.ts';
import { httpError } from './errors.ts';
import { bodyInt, bodyText, toText } from './text.ts';
import { MAX_CARDS_PER_ENTRY } from './shared.ts';
import type { AreaCodeMode } from './types.ts';

/** The three files and the area-code mode they are in (`null`: not recorded, detected from names.bin). */
export interface BoardBuffers {
  names: Buffer;
  phone: Buffer;
  cards: Buffer;
  areaCodeMode: AreaCodeMode | null;
}
/**
 * Fields of a resident edit; only those present are changed (see applyResidentEdit).
 * An edit of one directory code, as sent by the page or API (values are checked when applied); a field left out is
 * left as it is.
 */
export interface ResidentEdit {
  directoryCode?: unknown;
  name?: unknown;
  vendor?: unknown;
  hidden?: unknown;
  cards?: unknown;
  areaCode?: unknown;
  phone?: unknown;
  entryCode?: unknown;
  securityLevel?: unknown;
  elevatorRef?: unknown;
  floor?: unknown;
}
export interface EditOptions {
  areaCodeSlots?: number;
  /**
   * Zeros for security level and elevator reference mean the unset byte (`0xFF`), not "no access". Set for values
   * decoded from a copy, and for people's edits on a board that has no security levels.
   */
  zeroAccessIsUnset?: boolean;
  /**
   * Internal to `buildFiles` and `checkRoundTrip`: allows stored out-of-range floors (0-254), security level 31,
   * and raw decoded local phone values while treating zero access/elevator as unset (0xFF).
   */
  stored?: boolean;
  /**
   * When `true`, assigning a card whose record has `0xFFFF` owner bytes (no directory code)
   * reuses that record slot in place instead of refusing with 409. Defaults to `false`.
   */
  adoptUnassignedCards?: boolean;
  /**
   * Internal to `buildFiles`: area-code table slots claimed by working residents (including orphan
   * slots whose table entry is blank) so editing another resident never allocates over them.
   */
  reservedAreaSlots?: ReadonlySet<number>;
}
interface AreaCodeUse {
  index: number;
  code: string | null;
  uses: number;
}

const PHONE_FIELDS = [
  'areaCode',
  'phone',
  'entryCode',
  'securityLevel',
  'elevatorRef',
  'floor',
] as const;
const NAMES_AREA_CODE_SLOTS = 255;

const digits = (text: unknown): string => toText(text).replace(/\D/g, '');

/**
 * Right-justify decimal digits into nbytes (leading-F padding), matching the bcd() decoder.
 * Empty -> all 0xFF (the "unset" convention the parsers use).
 */
export function encodeBcd(value: unknown, nbytes: number): Buffer {
  const typed = digits(value);
  if (!typed) return Buffer.alloc(nbytes, 0xff);
  if (typed.length > nbytes * 2) throw httpError(`"${typed}" is too long for ${nbytes * 2} digits`);
  const nibbles = typed
    .padStart(nbytes * 2, 'f')
    .split('')
    .map((digit) => (digit === 'f' ? 0xf : Number(digit)));
  const out = Buffer.alloc(nbytes);
  for (let i = 0; i < nbytes; i++)
    out[i] = ((nibbles[i * 2] ?? 0) << 4) | (nibbles[i * 2 + 1] ?? 0);
  return out;
}

const dirStart = (names: Buffer, mode: AreaCodeMode | null) =>
  namesLayout(names, mode).directoryOffset;
const phoneMode = (names: Buffer, mode: AreaCodeMode | null) =>
  namesLayout(names, mode).areaCodeMode;

/**
 * Directory code at the gate's digit count (names.bin 0x40); shorter input gets leading zeros.
 *
 * @param names - Raw `names.bin` buffer.
 * @param value - Input value.
 * @returns `string` result.
 * @throws HTTP 400 error on invalid input or conflict.
 */
function dirCode(names: Buffer, value: unknown): string {
  const digitCount = namesDirDigits(names);
  const code = digits(value).padStart(digitCount, '0');
  if (!digits(value) || code.length !== digitCount)
    throw httpError(`A ${digitCount}-digit directory code is required`);
  return code;
}

/**
 * Find names entry.
 *
 * @param names - Raw `names.bin` buffer.
 * @param mode - Its area-code mode.
 * @param code - Directory code, HTTP status code, or verification code.
 * @returns `number` result.
 */
function findNamesEntry(
  names: Buffer,
  mode: AreaCodeMode | null,
  code: string | null,
): number | null {
  for (
    let offset = dirStart(names, mode);
    offset + NAMES_ENTRY_SIZE <= names.length;
    offset += NAMES_ENTRY_SIZE
  ) {
    if (namesEntryCode(names, offset) === code) return offset;
  }
  return null;
}

const isEntryAt = (names: Buffer, offset: number): boolean =>
  namesEntryCode(names, offset) !== null;

/**
 * Offset just past the last directory entry.
 *
 * @param names - Raw `names.bin` buffer.
 * @param mode - Its area-code mode.
 * @returns `number` result.
 */
function directoryEnd(names: Buffer, mode: AreaCodeMode | null): number {
  let offset = dirStart(names, mode);
  while (isEntryAt(names, offset)) offset += NAMES_ENTRY_SIZE;
  return offset;
}

/**
 * Offset just past the last used phone record.
 *
 * @param phone - Gate system phone number (digits or formatted).
 * @returns `number` result.
 */
function phoneEnd(phone: Buffer): number {
  let end = 0;
  forEachPhoneRecord(phone, (_, offset) => {
    end = offset + PHONE_RECORD_SIZE;
  });
  return end;
}

// DoorKing32 order: empty slots, then residents (shown or hidden), then vendors; each by name ignoring case.
const entryGroup = (names: Buffer, offset: number): number =>
  (names[offset + 15] ?? 0) & 0x01 ? 2 : isEmptySlot(names, offset) ? 0 : 1;
const nameKey = (name: string): string => name.toUpperCase();

/**
 * Writes the middle shown-entry pointer at 0xF8-0xFA, as DoorKing32 does on save. Unchanged when nothing is shown.
 * The stored offset always counts from the 255-mode directory start (0xF80).
 *
 * @param names - Raw `names.bin` buffer.
 * @param mode - Its area-code mode.
 */
function updateMiddlePointer(names: Buffer, mode: AreaCodeMode | null): void {
  const start = dirStart(names, mode);
  const shown: number[] = [];
  for (let offset = start; isEntryAt(names, offset); offset += NAMES_ENTRY_SIZE)
    if (names[offset + 15] === 0x20) shown.push(offset);
  if (!shown.length) return;
  const mid = shown[Math.floor((shown.length - 1) / 2)];
  if (mid === undefined) return;
  const offset = mid + (NAMES_LAYOUTS[255].directoryOffset - start);
  names[NAMES_MIDDLE_POINTER_OFFSET] = (offset >> 16) & 0xff;
  names[NAMES_MIDDLE_POINTER_OFFSET + 1] = (offset >> 8) & 0xff;
  names[NAMES_MIDDLE_POINTER_OFFSET + 2] = offset & 0xff;
}

/**
 * Recomputes the middle pointer only when the directory itself changed, so other edits leave the header alone.
 *
 * @param before - names.bin before the change.
 * @param beforeMode - Its area-code mode.
 * @param result - Verified operation result (in its own area-code mode).
 * @returns `T` result.
 */
export function withPointer<T extends { names: Buffer; areaCodeMode: AreaCodeMode | null }>(
  before: Buffer,
  beforeMode: AreaCodeMode | null,
  result: T,
): T {
  const start = dirStart(before, beforeMode);
  const end = Math.max(
    directoryEnd(before, beforeMode),
    directoryEnd(result.names, result.areaCodeMode),
  );
  if (!before.subarray(start, end).equals(result.names.subarray(start, end)))
    updateMiddlePointer(result.names, result.areaCodeMode);
  return result;
}

export function findPhoneRecord(phone: Buffer, code: string): number | null {
  let found: number | null = null;
  forEachPhoneRecord(phone, (rec, offset) => {
    if (bcd(rec.subarray(0, 2)) === code) {
      found = offset;
      return false;
    }
    return undefined;
  });
  return found;
}

/** Area-code slots allowed by the gate's "Area codes" setting ('10 Area Codes' or '255 Area Codes'). */
export const areaCodeLimit = (setting: unknown): AreaCodeMode =>
  /^\s*10\b/.test(toText(setting)) ? 10 : NAMES_AREA_CODE_SLOTS;

/**
 * Finds the area-code table index for value, appending to the first free slot (below limit) when absent.
 * '' -> 0xFF (none). An area code is 3 digits, or 4 as 1 + area code for long-distance dialing (DoorKing manual:
 * "Alternate Area Code"); the 4-digit form is stored as all 4 BCD digits (1315 -> 13 15).
 *
 * @param names - Raw `names.bin` buffer.
 * @param mode - Its area-code mode.
 * @param value - Input value.
 * @param [limit] - Maximum number of rows to return.
 * @returns `number` result.
 * @throws HTTP 400 error on invalid input or conflict.
 */
function ensureAreaCodeIndex(
  names: Buffer,
  mode: AreaCodeMode | null,
  value: unknown,
  limit: number = NAMES_AREA_CODE_SLOTS,
  phone: Buffer,
  reservedAreaSlots?: ReadonlySet<number>,
): number {
  const typed = digits(value);
  if (!typed) return 0xff;
  if (!/^(\d{3}|1\d{3})$/.test(typed))
    throw httpError(`Area code must be 3 digits, or 4 starting with 1 (got "${typed}")`);
  const { areaCodeOffset, areaCodeSlots, areaCodeMode } = namesLayout(names, mode);
  const max = Math.min(limit, areaCodeSlots);
  const want = encodeBcd(typed, 2);
  for (let i = 0; i < areaCodeSlots; i++) {
    const offset = areaCodeOffset + i * 2;
    if (offset + 2 > names.length) break;
    if (names.subarray(offset, offset + 2).equals(want)) return i;
  }
  const used = new Set(phoneAreaIndexes(phone, areaCodeMode).map(([, idx]) => idx));
  let firstUnused = -1;
  let free = -1;
  for (let i = 0; i < max; i++) {
    const offset = areaCodeOffset + i * 2;
    if (offset + 2 > names.length) break;
    if (used.has(i) || reservedAreaSlots?.has(i)) continue;
    if (names[offset] === 0xff && names[offset + 1] === 0xff) {
      free = i;
      break;
    }
    if (firstUnused < 0) firstUnused = i;
  }
  if (free < 0) free = firstUnused;
  if (free < 0) throw httpError(`No free area-code slots on the gate (limit ${max})`);
  want.copy(names, areaCodeOffset + free * 2);
  return free;
}

/**
 * Each phone record's area-code index (0xFF = none), keyed by phone-record offset (unused records skipped).
 *
 * @param phone - Gate system phone number (digits or formatted).
 * @param [mode] - Operation or layout mode.
 * @returns `[number, number][]` result.
 */
function phoneAreaIndexes(phone: Buffer, mode = 255): [number, number][] {
  const out: [number, number][] = [];
  forEachPhoneRecord(phone, (rec, phoneOffset) => {
    const i = readPhoneFields(rec, mode).areaCodeIndex;
    out.push([phoneOffset, i === undefined || i === null ? 0xff : i]);
  });
  return out;
}

/**
 * The area-code table with how many phone records use each entry: [{ index, code, uses }].
 *
 * @param names - Raw `names.bin` buffer.
 * @param phone - Gate system phone number (digits or formatted).
 * @param mode - The files' area-code mode.
 * @returns `AreaCodeUse[]` result.
 */
export function areaCodeUsage(
  names: Buffer,
  phone: Buffer,
  mode: AreaCodeMode | null,
): AreaCodeUse[] {
  const { areaCodeOffset, areaCodeSlots, areaCodeMode } = namesLayout(names, mode);
  const uses: Record<number, number> = {};
  for (const [, i] of phoneAreaIndexes(phone, areaCodeMode))
    if (i !== 0xff) uses[i] = (uses[i] || 0) + 1;
  const out: AreaCodeUse[] = [];
  for (let i = 0; i < areaCodeSlots; i++) {
    const offset = areaCodeOffset + i * 2;
    if (offset + 2 > names.length) break;
    const rec = names.subarray(offset, offset + 2);
    if (rec[0] === 0xff && rec[1] === 0xff) continue;
    out.push({ index: i, code: bcd(rec), uses: uses[i] || 0 });
  }
  return out;
}

/**
 * Puts the files in the layout DoorKing's software leaves after an edit (verified against a gate edited with it,
 * 2026-11-16): the directory in DoorKing32 order (empty slots, residents, vendors; by name ignoring case; ties and
 * empty slots keep their current order) with the middle pointer recomputed, and cards.bin sorted by card number and
 * packed from the first record. Unused area-code slots are left as stored. Run after
 * users' edits only: files rebuilt from stored values keep the gate's layout.
 *
 * @param buffers - Board file buffers (`names`, `phone`, `cards`).
 * @param before - Optional pre-edit buffers; when supplied, unchanged directory/card regions stay byte-identical.
 * @returns `BoardBuffers` result.
 */
export function tidyBoard(
  buffers: BoardBuffers,
  before?: Pick<BoardBuffers, 'names' | 'cards' | 'areaCodeMode'>,
): BoardBuffers {
  const mode = buffers.areaCodeMode;
  const start = dirStart(buffers.names, mode);
  const end = directoryEnd(buffers.names, mode);
  const dirUnchanged =
    before !== undefined &&
    before.areaCodeMode === mode &&
    dirStart(before.names, before.areaCodeMode) === start &&
    directoryEnd(before.names, before.areaCodeMode) === end &&
    before.names.subarray(start, end).equals(buffers.names.subarray(start, end));

  let names = buffers.names;
  if (dirUnchanged) {
    const ptrEnd = NAMES_MIDDLE_POINTER_OFFSET + 3;
    if (
      !before.names
        .subarray(NAMES_MIDDLE_POINTER_OFFSET, ptrEnd)
        .equals(buffers.names.subarray(NAMES_MIDDLE_POINTER_OFFSET, ptrEnd))
    ) {
      names = Buffer.from(buffers.names);
      before.names.copy(names, NAMES_MIDDLE_POINTER_OFFSET, NAMES_MIDDLE_POINTER_OFFSET, ptrEnd);
    }
  } else {
    names = Buffer.from(buffers.names);
    const entries = [];
    for (let offset = start; offset < end; offset += NAMES_ENTRY_SIZE) {
      entries.push({
        group: entryGroup(names, offset),
        key: nameKey(names.toString('latin1', offset, offset + 15)),
        bytes: Buffer.from(names.subarray(offset, offset + NAMES_ENTRY_SIZE)),
      });
    }
    entries.sort((a, b) => a.group - b.group || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    entries.forEach((entry, i) => entry.bytes.copy(names, start + i * NAMES_ENTRY_SIZE));
    updateMiddlePointer(names, mode);
  }

  let cards = buffers.cards;
  if (before === undefined || !before.cards.equals(buffers.cards)) {
    const recs: Buffer[] = [];
    forEachCardRecord(buffers.cards, (rec) => {
      recs.push(Buffer.from(rec));
    });
    recs.sort((a, b) => a.readUInt16BE(0) - b.readUInt16BE(0));
    cards = Buffer.alloc(buffers.cards.length, 0xff);
    recs.forEach((record, i) => record.copy(cards, i * CARD_RECORD_SIZE));
  }
  return { names, phone: buffers.phone, cards, areaCodeMode: mode };
}

type NamesOf = Pick<BoardBuffers, 'names' | 'areaCodeMode'>;

// "directory code 101 (Smith, J)" for conflict messages; names is optional.
function holderLabel(bufs: NamesOf | undefined, code: string | null): string {
  const offset = bufs ? findNamesEntry(bufs.names, bufs.areaCodeMode, code) : null;
  const name =
    bufs && offset !== null ? bufs.names.toString('latin1', offset, offset + 15).trim() : '';
  return `directory code ${code}${name ? ` (${name})` : ''}`;
}

/**
 * Parses a card list into normalized decimal card numbers ("5" and "00005" both become "5").
 * Top-level `null`/`undefined` yields an empty set (clear all); every item must be a string or finite number.
 */
export function parseCardNumbers(desired: unknown): Set<string> {
  if (desired === undefined || desired === null) return new Set();
  if (!Array.isArray(desired)) throw httpError('Cards must be a list of card numbers', 400);
  const out = new Set<string>();
  for (const item of desired) {
    if (typeof item !== 'string' && !(typeof item === 'number' && Number.isFinite(item))) {
      throw httpError('Card number must be text', 400);
    }
    const digitsOnly = String(item).replace(/\D/g, '');
    if (digitsOnly) out.add(String(Number(digitsOnly)));
  }
  return out;
}

// Adds missing card numbers to free (all-0xFF) slots and clears removed ones. Mass-Enable records (byte 2 = 0xAB)
// and cards held by another directory code are refused (409).
function applyCards(
  cards: Buffer,
  code: string,
  desired: unknown,
  names?: NamesOf,
  adoptUnassignedCards = false,
): void {
  const want = parseCardNumbers(desired);
  const have = new Set<string>();
  const free: number[] = [];
  const codeBcd = encodeBcd(code, 2);
  for (let offset = 0; offset + CARD_RECORD_SIZE <= cards.length; offset += CARD_RECORD_SIZE) {
    const rec = cards.subarray(offset, offset + CARD_RECORD_SIZE);
    if (allFF(rec)) {
      free.push(offset);
      continue;
    }
    if (bcd(rec.subarray(2, 4)) !== code) continue;
    const num = String(rec.readUInt16BE(0));
    if (want.has(num)) {
      have.add(num);
      continue;
    }
    cards.fill(0xff, offset, offset + CARD_RECORD_SIZE); // remove
    free.push(offset);
  }
  if (want.size > MAX_CARDS_PER_ENTRY && [...want].some((card) => !have.has(card))) {
    throw httpError(
      `A directory code can have at most ${MAX_CARDS_PER_ENTRY} cards (${want.size} given)`,
    );
  }
  for (const cardNumber of want) {
    const num = Number(cardNumber);
    if (have.has(cardNumber)) continue;
    if (num < MIN_CARD_NUMBER || num > MAX_CARD_NUMBER) {
      throw httpError(
        `Card number ${cardNumber} is out of range (device codes are ${String(MIN_CARD_NUMBER).padStart(5, '0')}-${MAX_CARD_NUMBER})`,
      );
    }
    let adoptedOffset: number | null = null;
    forEachCardRecord(cards, (rec, recOffset) => {
      if (rec.readUInt16BE(0) !== num) return;
      if (rec[2] === MASS_ENABLE)
        throw httpError(
          `Card ${num} is already enabled via Mass-Enable (security level ${rec[3]})`,
          409,
        );
      const owner = bcd(rec.subarray(2, 4));
      if (owner === '') {
        if (adoptUnassignedCards && !/^0+$/.test(code)) {
          if (adoptedOffset !== null) {
            throw httpError(`Card ${num} has multiple unassigned records on the gate`, 409);
          }
          // Unassigned record (0xFFFF owner bytes): reuse its slot instead of creating a duplicate.
          adoptedOffset = recOffset;
          return;
        }
        throw httpError(
          adoptUnassignedCards
            ? `Card ${num} has no owner on the gate. Assign it to a person with a non-zero directory code.`
            : `Card ${num} is on the gate without an owner and can't be assigned here.`,
          409,
        );
      }
      if (owner !== code)
        throw httpError(`Card ${num} is already assigned to ${holderLabel(names, owner)}`, 409);
    });
    const offset = adoptedOffset !== null ? adoptedOffset : free.shift();
    if (offset === undefined || offset === null) throw httpError('No free card slots on the gate');
    cards.writeUInt16BE(num, offset);
    codeBcd.copy(cards, offset + 2);
  }
}

/**
 * edit: { directoryCode (required), name, hidden, vendor, areaCode, phone, entryCode, securityLevel,
 *   elevatorRef, floor, cards[] }. Only provided fields are changed. Returns new buffers.
 * opts.areaCodeSlots limits where a new area code may go (see areaCodeLimit).
 * A name typed by a user: refused (400) when it has a character the files can't hold (one byte each, plain ASCII
 * 0x20-0x7E; "Œ" would otherwise be stored as "R"). Names already on the gate aren't checked.
 *
 * @param name - Display name or filename.
 * @throws HTTP 400 error on invalid input or conflict.
 */
export function checkName(name: unknown): void {
  const bad = [...bodyText(name, 'name')].find((char) => char < ' ' || char > '~');
  if (bad)
    throw httpError(
      `Names can use only plain letters, digits, spaces and punctuation ("${bad}" can't be stored on the gate)`,
    );
}

/**
 * Apply resident edit.
 *
 * @param buffers - Board file buffers (`names`, `phone`, `cards`).
 * @param edit - `ResidentEdit` value.
 * @param [opts] - Optional settings.
 * @returns `BoardBuffers` result.
 */
export function applyResidentEdit(
  buffers: BoardBuffers,
  edit: ResidentEdit,
  opts: EditOptions = {},
): BoardBuffers {
  return withPointer(buffers.names, buffers.areaCodeMode, editBuffers(buffers, edit, opts));
}

function editBuffers(
  buffers: BoardBuffers,
  edit: ResidentEdit,
  opts: EditOptions = {},
): BoardBuffers {
  const names = Buffer.from(buffers.names);
  let phone: Buffer = Buffer.from(buffers.phone);
  const cards = Buffer.from(buffers.cards);
  const mode = buffers.areaCodeMode;
  const named: NamesOf = { names, areaCodeMode: mode };
  const code = dirCode(names, edit.directoryCode);
  const entry = findNamesEntry(names, mode, code);
  if (entry === null) throw httpError(`No directory entry for code ${code}`, 404);
  if ('name' in edit)
    names.write(bodyText(edit.name, 'name').slice(0, 15).padEnd(15, ' '), entry, 15, 'latin1');
  if ('vendor' in edit || 'hidden' in edit)
    names[entry + 15] = editedFlag(names[entry + 15] ?? 0, edit);
  let phoneOffset = findPhoneRecord(phone, code);
  const phoneValueGiven = PHONE_FIELDS.some(
    (key) => key in edit && bodyText(edit[key], key) !== '',
  );
  if (phoneOffset === null && !phoneValueGiven) {
    if ('cards' in edit) applyCards(cards, code, edit.cards, named, opts.adoptUnassignedCards);
    return { names, phone, cards, areaCodeMode: mode };
  }
  if (phoneOffset === null) {
    phone = insertPhoneRecord(phone, code, names);
    phoneOffset = findPhoneRecord(phone, code);
    if (phoneOffset === null) throw new Error(`Inserted phone record for ${code} not found`);
  }
  if ('areaCode' in edit || 'phone' in edit) editPhoneNumber(named, phone, phoneOffset, edit, opts);
  if ('entryCode' in edit) editEntryCode(named, phone, phoneOffset, edit.entryCode);
  if ('securityLevel' in edit || 'elevatorRef' in edit) {
    phone[phoneOffset + 8] = editedAccessByte(
      phone[phoneOffset + 8] ?? 0xff,
      edit,
      opts.stored === true || opts.zeroAccessIsUnset === true || blankAccessByte(names) === 0xff,
      opts.stored === true,
    );
  }
  if ('floor' in edit) {
    phone[phoneOffset + 9] = floorByteOf(edit.floor, opts.stored === true);
  }
  if ('cards' in edit) applyCards(cards, code, edit.cards, named, opts.adoptUnassignedCards);
  return { names, phone, cards, areaCodeMode: mode };
}

/**
 * The names entry flag byte with vendor (bit 0) and shown (bit 5) as edited: hidden clears bit 5, and vendors are never
 * shown, so it stays clear for them.
 *
 * @param flag - `number` value.
 * @param edit - `ResidentEdit` value.
 * @returns `number` result.
 */
function editedFlag(flag: number, edit: ResidentEdit): number {
  const withVendor = 'vendor' in edit ? (edit.vendor ? flag | 0x01 : flag & ~0x01) : flag;
  if (!('hidden' in edit)) return withVendor;
  const vendor = 'vendor' in edit ? edit.vendor : withVendor & 0x01;
  return edit.hidden || vendor ? withVendor & ~0x20 : withVendor | 0x20;
}

function editPhoneNumber(
  { names, areaCodeMode }: NamesOf,
  phone: Buffer,
  phoneOffset: number,
  edit: ResidentEdit,
  opts: EditOptions,
): void {
  const mode = phoneMode(names, areaCodeMode);
  const fields = readPhoneFields(
    phone.subarray(phoneOffset, phoneOffset + PHONE_RECORD_SIZE),
    mode,
  );
  if ('areaCode' in edit) {
    const index = ensureAreaCodeIndex(
      names,
      areaCodeMode,
      edit.areaCode,
      opts.areaCodeSlots,
      phone,
      opts.reservedAreaSlots,
    );
    fields.areaCodeIndex = index === 0xff ? null : index;
  }
  if ('phone' in edit) {
    fields.phone = opts.stored
      ? toText(edit.phone).trim().replace(/-/g, '') || null
      : localNumberOf(edit.phone);
  }
  writePhoneFields(phone, phoneOffset, fields, mode);
}

// The local number's digits as typed: leading zeros are stored as such (see writePhoneFields), so none are added.
function localNumberOf(value: unknown): string | null {
  const number = digits(value);
  if (number.length > 7)
    throw httpError('Phone number is the 7-digit local number (area code is separate)');
  return number || null;
}

/**
 * Sets the entry code; a code another record already has is refused (409).
 *
 * @param names - names.bin and its area-code mode.
 * @param phone - Gate system phone number (digits or formatted).
 * @param phoneOffset - `number` value.
 * @param entryCode - `unknown` value.
 * @throws HTTP 400 error on invalid input or conflict.
 */
function editEntryCode(
  names: NamesOf,
  phone: Buffer,
  phoneOffset: number,
  entryCode: unknown,
): void {
  const bytes = encodeBcd(entryCode, 2);
  const changed =
    !bytes.equals(phone.subarray(phoneOffset + 6, phoneOffset + 8)) && digits(entryCode);
  const holder = changed ? entryCodeHolder(phone, bytes, phoneOffset) : null;
  if (holder !== null) {
    throw httpError(
      `Entry code ${digits(entryCode)} is already used by ${holderLabel(names, bcd(phone.subarray(holder, holder + 2)))}`,
      409,
    );
  }
  bytes.copy(phone, phoneOffset + 6);
}

/** Offset of another phone record with this entry code, or `null`. */
function entryCodeHolder(phone: Buffer, bytes: Buffer, skipOffset: number): number | null {
  let found: number | null = null;
  forEachPhoneRecord(phone, (rec, offset) => {
    if (offset !== skipOffset && bytes.equals(rec.subarray(6, 8))) {
      found = offset;
      return false;
    }
    return undefined;
  });
  return found;
}

const isZero = (value: unknown): boolean =>
  value !== '' && value !== undefined && value !== null && Number(value) === 0;

// Phone record byte 8 as edited (bits 0-4 security level, bits 5-7 elevator reference - 1). Zeros mean unset (0xFF) only
// with zeroIsUnset (EditOptions.zeroAccessIsUnset, or an image without MemPLUS). Otherwise level 0 is "no access" and
// must be written.
function editedAccessByte(
  byte: number,
  edit: ResidentEdit,
  zeroIsUnset: boolean,
  stored = false,
): number {
  const given = (['securityLevel', 'elevatorRef'] as const).filter((key) => key in edit);
  const allZero = given.every((key) => isZero(edit[key]));
  const mayStayUnset = zeroIsUnset || !('securityLevel' in edit);
  if (allZero && mayStayUnset && (given.length === 2 || byte === 0xff)) return 0xff;
  let out = byte === 0xff ? 0 : byte;
  if ('securityLevel' in edit) out = (out & 0xe0) | securityLevelOf(edit.securityLevel, stored);
  // Level 0 with elevator 0 sets no access and leaves the elevator reference as it is.
  if ('elevatorRef' in edit && !(allZero && given.length === 2))
    out = (out & 0x1f) | ((elevatorRefOf(edit.elevatorRef) - 1) << 5);
  return out;
}

function securityLevelOf(value: unknown, stored = false): number {
  // A blank is not a level: Number('') and Number(null) are 0, which would take the resident's access away.
  const level = value === '' || value === null || value === undefined ? NaN : Number(value);
  const max = stored ? 31 : 30;
  if (!Number.isInteger(level) || level < 0 || level > max)
    throw httpError(`Security level must be 0-${max}`);
  return level;
}

function elevatorRefOf(value: unknown): number {
  const ref = Number(value);
  if (!Number.isInteger(ref) || ref < 1 || ref > 8)
    throw httpError('Elevator reference must be 1-8');
  return ref;
}

// Floor 1-64 (0-254 for stored rebuilds), or 0xFF for none (blank).
function floorByteOf(value: unknown, stored = false): number {
  if (value === '' || value === undefined || value === null) return 0xff;
  const floor = Number(value);
  const min = stored ? 0 : 1;
  const max = stored ? 254 : 64;
  if (!Number.isInteger(floor) || floor < min || floor > max)
    throw httpError(`Floor must be ${min}-${max} or blank`);
  return floor;
}

/**
 * Sets whether a directory code is shown in the entry-panel directory: a resident is shown only with a name and a
 * phone number; a vendor never is. Applied to users' adds and edits, not to rebuilds from stored values.
 *
 * @param buffers - Board file buffers (`names`, `phone`, `cards`).
 * @param directoryCode - Directory code (with or without leading zeros).
 * @returns `BoardBuffers` result.
 */
export function applyShownRule(
  buffers: BoardBuffers,
  directoryCode: string,
  { preserveHidden = false }: { preserveHidden?: boolean } = {},
): BoardBuffers {
  const names = Buffer.from(buffers.names);
  const mode = buffers.areaCodeMode;
  const code = dirCode(names, directoryCode);
  const entry = findNamesEntry(names, mode, code);
  if (entry === null) return buffers;
  const phoneOffset = findPhoneRecord(buffers.phone, code);
  const phone =
    phoneOffset === null
      ? null
      : readPhoneFields(
          buffers.phone.subarray(phoneOffset, phoneOffset + PHONE_RECORD_SIZE),
          phoneMode(names, mode),
        ).phone;
  const flag = names[entry + 15] ?? 0;
  const canShow =
    !(flag & 0x01) &&
    names.toString('latin1', entry, entry + 15).trim() !== '' &&
    phone !== undefined &&
    phone !== null;
  const shown = preserveHidden ? canShow && Boolean(flag & 0x20) : canShow;
  names[entry + 15] = shown ? flag | 0x20 : flag & ~0x20;
  return withPointer(buffers.names, mode, { ...buffers, names });
}

export function deleteResident(buffers: BoardBuffers, directoryCode: string): BoardBuffers {
  const names = Buffer.from(buffers.names);
  const phone = Buffer.from(buffers.phone);
  const cards = Buffer.from(buffers.cards);
  const mode = buffers.areaCodeMode;
  const code = dirCode(names, directoryCode);
  const entry = findNamesEntry(names, mode, code);
  if (entry === null) throw httpError(`No directory entry for code ${code}`, 404);
  names.fill(0x20, entry, entry + 15);
  names[entry + 15] = 0x00;
  const phoneOffset = findPhoneRecord(phone, code);
  if (phoneOffset !== null) {
    phone.fill(0xff, phoneOffset + 2, phoneOffset + 8);
    phone[phoneOffset + 8] = blankAccessByte(names);
    phone[phoneOffset + 9] = 0xff;
  }
  applyCards(cards, code, []);
  return withPointer(buffers.names, mode, { names, phone, cards, areaCodeMode: mode });
}

export function removeDirectoryCode(buffers: BoardBuffers, directoryCode: string): BoardBuffers {
  const names = Buffer.from(buffers.names);
  const phone = Buffer.from(buffers.phone);
  const cards = Buffer.from(buffers.cards);
  const mode = buffers.areaCodeMode;
  const code = dirCode(names, directoryCode);
  const entry = findNamesEntry(names, mode, code);
  if (entry === null) throw httpError(`No directory entry for code ${code}`, 404);
  const namesEnd = directoryEnd(names, mode);
  names.copyWithin(entry, entry + NAMES_ENTRY_SIZE, namesEnd);
  names.fill(0xff, namesEnd - NAMES_ENTRY_SIZE, namesEnd);
  const phoneOffset = findPhoneRecord(phone, code);
  if (phoneOffset !== null) {
    const recordsEnd = phoneEnd(phone);
    phone.copyWithin(phoneOffset, phoneOffset + PHONE_RECORD_SIZE, recordsEnd);
    phone.fill(0xff, recordsEnd - PHONE_RECORD_SIZE, recordsEnd);
  }
  applyCards(cards, code, []);
  return withPointer(buffers.names, mode, { names, phone, cards, areaCodeMode: mode });
}

function memoryEntries(names: Buffer): number | null {
  const field = SYSTEM_MEMORY;
  const decoded = field
    ? field.type.decode(names.subarray(field.offset, field.offset + field.type.size))
    : '';
  return /^\d+$/.test(decoded) ? Number(decoded) : null;
}
const SYSTEM_MEMORY = GATE_SETTING_FIELDS.find((field) => field.key === 'systemMemory');

/** Byte 8 of a blank phone record on this image: 0xFF on a board without MemPLUS (names.bin 0xFB = 0x00), otherwise 0x01. */
export function blankAccessByte(names: Buffer): number {
  return names[MEMORY_CHIPS_OFFSET] === 0x00 ? 0xff : 0x01;
}

/**
 * The security level a blank phone record decodes to on this image: '0' (byte 8 = 0xFF) on a board without MemPLUS,
 * otherwise '1' (byte 8 = 0x01). The server writes that record for a new entry, an entry's first phone record and a
 * deleted entry, so the level is not an edit.
 *
 * @param names - Raw `names.bin` buffer.
 * @returns The level as change lists show it.
 */
export function blankSecurityLevel(names: Buffer): string {
  return blankAccessByte(names) === 0xff ? '0' : '1';
}

/**
 * The directory codes of the entries that hold no name, phone number, entry code, cards or floor, as a deleted entry
 * is left. Its phone record still holds the security level the server wrote for it.
 *
 * @param bufs - The working-copy board buffers.
 * @returns The codes, as residentRows lists them.
 */
export function blankEntryCodes(bufs: BoardBuffers): Set<string> {
  return new Set(
    residentRows(bufs)
      .rows.filter(
        (row) =>
          row.name === '' &&
          row.phone === '' &&
          row.entryCode === '' &&
          row.floor === '' &&
          row.cards.length === 0,
      )
      .map((row) => row.directoryCode),
  );
}

/**
 * Inserts a new directory code: the names entry goes in DoorKing32's name order and the phone record
 * (fields blank, byte 8 from blankAccessByte) in code order; later entries/records move down. Refused when the directory already
 * holds as many codes as the gate's System memory.
 *
 * @param buffers - Board file buffers (`names`, `phone`, `cards`).
 * @param code - Directory code, HTTP status code, or verification code.
 * @param name - Display name or filename.
 * @param flag - `number` value.
 * @returns `BoardBuffers` result.
 * @throws HTTP 400/409 error on invalid input or conflict.
 */
function insertDirectoryCode(
  buffers: BoardBuffers,
  code: string,
  name: string,
  flag: number,
): BoardBuffers {
  const names = Buffer.from(buffers.names);
  const phone = Buffer.from(buffers.phone);
  const mode = buffers.areaCodeMode;
  const nEnd = directoryEnd(names, mode);
  const memory = memoryEntries(names);
  if (memory !== null && (nEnd - dirStart(names, mode)) / NAMES_ENTRY_SIZE >= memory) {
    throw httpError(
      `The gate's memory holds ${memory} directory codes (System memory), and all are used. Remove one first.`,
      409,
    );
  }
  if (
    nEnd + NAMES_ENTRY_SIZE > names.length ||
    !names.subarray(nEnd, nEnd + NAMES_ENTRY_SIZE).every((byte) => byte === 0xff)
  ) {
    throw httpError('No room for another directory entry', 409);
  }
  const group = flag & 0x01 ? 2 : flag === 0 && !name.trim() ? 0 : 1;
  const key = nameKey(name);
  let at = dirStart(names, mode);
  for (; at < nEnd; at += NAMES_ENTRY_SIZE) {
    const entryGroupAt = entryGroup(names, at);
    if (
      entryGroupAt > group ||
      (entryGroupAt === group && nameKey(names.toString('latin1', at, at + 15)) > key)
    )
      break;
  }
  names.copyWithin(at + NAMES_ENTRY_SIZE, at, nEnd);
  names.write(name, at, 15, 'latin1');
  names[at + 15] = flag;
  names.write(code.padStart(4, ' '), at + 16, 4, 'latin1');

  return {
    names,
    phone: insertPhoneRecord(phone, code, names),
    cards: buffers.cards,
    areaCodeMode: mode,
  };
}

/**
 * A copy of phone.bin with a blank record for code (fields blank, byte 8 = 0x01, or 0xFF on a board without MemPLUS,
 * names.bin 0xFB = 0x00) in code order; later records move down.
 *
 * @param buf - Binary board file buffer.
 * @param code - Directory code, HTTP status code, or verification code.
 * @param names - Raw `names.bin` buffer.
 * @returns `Buffer` result.
 * @throws HTTP 409 error on invalid input or conflict.
 */
function insertPhoneRecord(buf: Buffer, code: string, names: Buffer): Buffer {
  const phone = Buffer.from(buf);
  const pEnd = phoneEnd(phone);
  if (pEnd + PHONE_RECORD_SIZE > phone.length)
    throw httpError('No room for another phone record', 409);
  let phoneOffset = pEnd;
  forEachPhoneRecord(phone, (rec, offset) => {
    if (Number(bcd(rec.subarray(0, 2))) > Number(code)) {
      phoneOffset = offset;
      return false;
    }
    return undefined;
  });
  phone.copyWithin(phoneOffset + PHONE_RECORD_SIZE, phoneOffset, pEnd);
  Buffer.concat([
    encodeBcd(code, 2),
    Buffer.from([0xff, 0xff, 0xff, 0xff, 0xff, 0xff, blankAccessByte(names), 0xff]),
  ]).copy(phone, phoneOffset);
  return phone;
}

/**
 * True when a directory slot is unused: blank name and flag 0x00 (no vendor/shown bits). A hidden resident
 * also has flag 0x00 but keeps its name, so the name check is what separates the two.
 *
 * @param names - Raw `names.bin` buffer.
 * @param offset - Byte offset.
 * @returns True when the condition holds.
 */
function isEmptySlot(names: Buffer, offset: number): boolean {
  return names[offset + 15] === 0x00 && names.toString('latin1', offset, offset + 15).trim() === '';
}

/** Available (vacant) directory codes that a new resident/vendor can be assigned to. */
export function emptySlots(names: Buffer, mode: AreaCodeMode | null): string[] {
  const out: string[] = [];
  for (let offset = dirStart(names, mode); isEntryAt(names, offset); offset += NAMES_ENTRY_SIZE) {
    if (isEmptySlot(names, offset)) {
      const code = namesEntryCode(names, offset);
      if (code !== null) out.push(code);
    }
  }
  return out;
}

export interface Duplicate {
  kind: 'directoryCode' | 'entryCode' | 'card';
  value: string;
  holders: string[];
  text: string;
}

/**
 * Values held by more than one entry (duplicate directory codes, entry codes, or cards) in pulled data so the page
 * can show them and a send can refuse them.
 */
export function findDuplicates({ names, phone, cards, areaCodeMode }: BoardBuffers): Duplicate[] {
  const out: Duplicate[] = [];
  const named: NamesOf = { names, areaCodeMode };
  const entries = new Map<string, string[]>();
  for (
    let offset = dirStart(names, areaCodeMode);
    isEntryAt(names, offset);
    offset += NAMES_ENTRY_SIZE
  ) {
    const code = namesEntryCode(names, offset);
    if (code === null) continue;
    entries.set(code, [
      ...(entries.get(code) || []),
      names.toString('latin1', offset, offset + 15).trim() || '(empty)',
    ]);
  }
  const records = new Map<string, number>();
  const entryCodes = new Map<string, string[]>();
  forEachPhoneRecord(phone, (rec) => {
    const code = bcd(rec.subarray(0, 2)) || '?';
    records.set(code, (records.get(code) || 0) + 1);
    const entry = allFF(rec.subarray(6, 8)) ? null : bcd(rec.subarray(6, 8));
    if (entry) entryCodes.set(entry, [...(entryCodes.get(entry) || []), holderLabel(named, code)]);
  });
  for (const code of new Set([...entries.keys(), ...records.keys()])) {
    const list = entries.get(code) || [];
    const recordCount = records.get(code) || 0;
    if (list.length < 2 && recordCount < 2) continue;
    const holders = list.length > 1 ? list : [`${recordCount} phone records`];
    out.push({
      kind: 'directoryCode',
      value: code,
      holders,
      text: `Directory code ${code} is used ${Math.max(list.length, recordCount)} times (${holders.join('; ')})`,
    });
  }
  for (const [value, holders] of entryCodes) {
    if (holders.length > 1)
      out.push({
        kind: 'entryCode',
        value,
        holders,
        text: `Entry code ${value} is used by ${holders.join(' and ')}`,
      });
  }
  const owners = new Map<string, Set<string>>();
  forEachCardRecord(cards, (rec) => {
    const num = String(rec.readUInt16BE(0)).padStart(5, '0');
    owners.set(num, (owners.get(num) || new Set()).add(bcd(rec.subarray(2, 4)) || '?'));
  });
  for (const [value, codes] of owners) {
    if (codes.size < 2) continue;
    const holders = [...codes].map((code) => holderLabel(named, code));
    out.push({
      kind: 'card',
      value,
      holders,
      text: `Card ${value} is assigned to ${holders.join(' and ')}`,
    });
  }
  return out;
}

/**
 * Adds a resident/vendor. A vacant unit code is filled in place; a code that isn't on the gate yet is
 * inserted (see insertDirectoryCode). A name is required (an entry with no name is itself the "empty"
 * state). Fields are applied via the same encoder used for edits, so the byte layout is identical to the gate's.
 *
 * @param buffers - Board file buffers (`names`, `phone`, `cards`).
 * @param entry - Resident/vendor entry data or history entry.
 * @param [opts] - Optional settings.
 * @returns `BoardBuffers` result.
 * @throws HTTP 400/409 error on invalid input or conflict.
 */
export function addEntry(
  buffers: BoardBuffers,
  entry: ResidentEdit,
  opts: EditOptions = {},
): BoardBuffers {
  const code = dirCode(buffers.names, entry && entry.directoryCode);
  if (!bodyText(entry.name, 'name').trim()) throw httpError('A name is required');
  const slot = findNamesEntry(buffers.names, buffers.areaCodeMode, code);
  if (slot !== null && !isEmptySlot(buffers.names, slot))
    throw httpError(`Directory code ${code} is already in use`, 409);
  if (slot === null && findPhoneRecord(buffers.phone, code) !== null)
    throw httpError(`Directory code ${code} has a phone record but no directory entry`, 409);
  return placeEntry(buffers, code, entry, opts, slot === null);
}

function placeEntry(
  buffers: BoardBuffers,
  code: string,
  entry: ResidentEdit,
  opts: EditOptions,
  insert: boolean,
): BoardBuffers {
  const vendor = Boolean(entry.vendor);
  const hidden = Boolean(entry.hidden);
  const name = bodyText(entry.name, 'name').slice(0, 15).padEnd(15, ' ');
  const start = insert
    ? insertDirectoryCode(buffers, code, name, vendor ? 0x01 : hidden ? 0x00 : 0x20)
    : buffers;
  return withPointer(
    buffers.names,
    buffers.areaCodeMode,
    editBuffers(start, { ...entry, directoryCode: code, vendor, hidden }, opts),
  );
}

export function addStoredEntry(
  buffers: BoardBuffers,
  entry: ResidentEdit,
  opts: EditOptions = {},
): BoardBuffers {
  const code = dirCode(buffers.names, entry && entry.directoryCode);
  if (
    findNamesEntry(buffers.names, buffers.areaCodeMode, code) !== null ||
    findPhoneRecord(buffers.phone, code) !== null
  ) {
    throw httpError(`Directory code ${code} is already in use`, 409);
  }
  return placeEntry(buffers, code, entry, opts, true);
}

/**
 * Converts names.bin and phone.bin to the given area-code mode (255 or 10), as DoorKing32 does when the
 * "Area codes" setting changes (matched against DoorKing32 snapshots):
 *   255 -> 10: area codes no phone record uses are dropped and the rest keep their order (at most 10);
 *     the table moves from 0xA41 to 0x44. DoorKing32 moves the directory from 0xF80 to 0xC00 and shrinks names.bin
 *     by 0x380; the result here is that image in its 64,000-byte wire shape (namesToWire), so [0xA41, 0xF80) is 0xFF.
 *   10 -> 255: the table moves back to 0xA41 (same indexes) and the directory to 0xF80: a 63,104-byte names.bin
 *     grows by 0x380, a 64,000-byte one keeps its length.
 * The input is read in the mode recorded with it (`buffers.areaCodeMode`).
 * phone.bin keeps its size; each record's area-code index and number are rewritten in the new layout.
 * The middle pointer is kept: it counts from 0xF80 in both modes.
 *
 * @param buffers - Board file buffers (`names`, `phone`, `cards`).
 * @param mode - Operation or layout mode.
 * @returns `BoardBuffers` result.
 * @throws HTTP 400 error on invalid input or conflict.
 */
export function convertAreaCodeMode(buffers: BoardBuffers, mode: number): BoardBuffers {
  const to = NAMES_LAYOUTS[mode as 255 | 10];
  if (!to) throw httpError(`Area-code mode must be 255 or 10 (got ${mode})`);
  const from = namesLayout(buffers.names, buffers.areaCodeMode);
  if (from.areaCodeMode === to.areaCodeMode) {
    return {
      names: Buffer.from(buffers.names),
      phone: Buffer.from(buffers.phone),
      cards: buffers.cards,
      areaCodeMode: to.areaCodeMode,
    };
  }
  const usage = areaCodeUsage(buffers.names, buffers.phone, buffers.areaCodeMode);
  const kept = to.areaCodeMode === 10 ? usage.filter((areaCode) => areaCode.uses) : usage;
  if (kept.length > to.areaCodeSlots) {
    throw httpError(
      `The working copy uses ${kept.length} area codes (${kept.map((areaCode) => areaCode.code).join(', ')}). Reduce them to ${to.areaCodeSlots} or fewer first.`,
      409,
    );
  }
  const newIndex = new Map(
    kept.map((areaCode, i) => [areaCode.index, to.areaCodeMode === 10 ? i : areaCode.index]),
  );

  const old = buffers.names;
  const shift = to.directoryOffset - from.directoryOffset;
  const names = Buffer.alloc(old.length + shift, 0xff);
  old.copy(names, 0, 0, NAMES_LAYOUTS[10].directoryOffset);
  old.copy(names, to.directoryOffset, from.directoryOffset);
  names.fill(
    0xff,
    from.areaCodeOffset,
    Math.min(from.areaCodeOffset + from.areaCodeSlots * 2, NAMES_LAYOUTS[10].directoryOffset),
  );
  for (const areaCode of kept) {
    const idx = newIndex.get(areaCode.index);
    if (idx !== undefined) encodeBcd(areaCode.code, 2).copy(names, to.areaCodeOffset + idx * 2);
  }

  const phone = Buffer.from(buffers.phone);
  forEachPhoneRecord(phone, (rec, phoneOffset) => {
    const fields = readPhoneFields(rec, from.areaCodeMode);
    const i =
      fields.areaCodeIndex === undefined || fields.areaCodeIndex === null
        ? undefined
        : newIndex.get(fields.areaCodeIndex);
    writePhoneFields(
      phone,
      phoneOffset,
      { ...fields, areaCodeIndex: i === undefined || i === null ? null : i },
      to.areaCodeMode,
    );
  });
  return {
    names: to.areaCodeMode === 10 ? namesToWire(names) : names,
    phone,
    cards: buffers.cards,
    areaCodeMode: to.areaCodeMode,
  };
}

/**
 * Changes "Num of Digits in Dir Code" (1-4), as DoorKing32 does (3 <-> 4 matched against DoorKing32 snapshots):
 *   increase: every code in names.bin, phone.bin and cards.bin gets leading zeros (701 -> 0701); order is unchanged.
 *   decrease: all resident data is wiped: the directory, area-code table and middle pointer in names.bin, and
 *     every phone.bin and cards.bin record become 0xFF. The rest of the names.bin header is kept.
 *
 * @param buffers - Board file buffers (`names`, `phone`, `cards`).
 * @param digitCount - `unknown` value.
 * @returns `BoardBuffers` result.
 * @throws HTTP 400 error on invalid input or conflict.
 */
export function convertDirDigits(buffers: BoardBuffers, digitCount: unknown): BoardBuffers {
  const count = bodyInt(digitCount, 'digits', {
    allowed: [1, 2, 3, 4],
    message: 'Directory code count must be 1, 2, 3 or 4',
  });
  const from = namesDirDigits(buffers.names);
  const layout = namesLayout(buffers.names, buffers.areaCodeMode);
  const names = Buffer.from(buffers.names);
  const phone = Buffer.from(buffers.phone);
  const cards = Buffer.from(buffers.cards);
  names[NAMES_DIR_DIGITS_OFFSET] = count;
  if (count < from) {
    names.fill(
      0xff,
      layout.areaCodeOffset,
      Math.min(layout.areaCodeOffset + layout.areaCodeSlots * 2, layout.directoryOffset),
    );
    names.fill(0xff, NAMES_MIDDLE_POINTER_OFFSET, NAMES_MIDDLE_POINTER_OFFSET + 3);
    names.fill(0xff, layout.directoryOffset);
    phone.fill(0xff);
    cards.fill(0xff);
  }
  if (count > from) {
    const pad = (code: string | null) => '0'.repeat(count - from) + code;
    for (
      let offset = layout.directoryOffset;
      isEntryAt(names, offset);
      offset += NAMES_ENTRY_SIZE
    ) {
      names.write(pad(namesEntryCode(names, offset)).padStart(4, ' '), offset + 16, 4, 'latin1');
    }
    forEachPhoneRecord(phone, (rec, phoneOffset) => {
      const code = bcd(rec.subarray(0, 2));
      if (code) encodeBcd(pad(code), 2).copy(phone, phoneOffset);
    });
    forEachCardRecord(cards, (rec, offset) => {
      const code = bcd(rec.subarray(2, 4));
      if (code) encodeBcd(pad(code), 2).copy(cards, offset + 2);
    });
  }
  return { names, phone, cards, areaCodeMode: buffers.areaCodeMode };
}
