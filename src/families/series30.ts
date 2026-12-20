/**
 * @module src/families/series30
 *
 * `GateFamilyAdapter` for DoorKing Series-30 systems (1833 / 1834 / 1835 / 1837 / 1838).
 * Wraps the existing Series-30 binary codecs (`board-files`, `gate-settings`, `gate-state`,
 * `residents-edit`, `gate-pull`, and `transports/index`) without altering any Series-30 behavior.
 */
import { diffBuffers, diffRecords, type RecordChange } from '../audit.ts';
import { GATE_SETTING_CHANGE_LABEL, SERIES30_MODELS } from '../board-profiles.ts';
import {
  allFF, BLOCK_SIZE, decodeRcvEvent, decodeRcvRelayNumbers, hasRingTrailer, hasValidDate, NAMES_PAD_LENGTH, namesModeEvidence, namesResidentCounts,
  orderRcvOut, packFullHttpBin, parseCardsBin, parseNamesBin, parseRcvOut, recordTime, residentRows, unpackFullHttpBin, type RcvRecord,
} from '../board-files.ts';
import { generateSafeEntryCode } from '../entry-codes.ts';
import {
  parseRelayStatus, SERIES30_BUILT_IN_RELAYS, SERIES30_ENTRY_CODE_DIGITS, SERIES30_IMAGE_SIZE, SERIES30_MAX_RELAYS,
} from '../gate-pull.ts';
import { applyGateSettings, decodeGateSettings, GATE_SETTING_FIELDS, type GateSetting } from '../gate-settings.ts';
import {
  buildFiles, checkRebuild, checkRoundTrip, decodeWorking, fileDifferences, RESIDENT_FIELD_LABELS, type WorkingState,
} from '../gate-state.ts';
import { logger } from '../logging.ts';
import { parseNanpPhone } from '../phone.ts';
import { withPointer, type BoardBuffers } from '../residents-edit.ts';
import { allOpenableRelays, commandRelaysOf } from '../shared.ts';
import { createGateTransport } from '../transports/index.ts';
import type { AreaCodeMode, BoardFiles, GatePrefs, ResidentRow } from '../types.ts';
import type { FamilyBuildOptions, GateFamilyAdapter } from './types.ts';

const SERIES30_CACHE_FILES = ['names.bin', 'phone.bin', 'cards.bin'] as const;
const RECORD_SIZE = 10;
const RING_RECORDS = 10000;
const MAX_CHANGE_DETAILS = 200;
// Record types (byte 4) DoorKing32 does not show (FUN_0053ebd0).
const HIDDEN_RECORD_TYPES = [0x03, 0x1f];

const FIELD_BY_KEY = new Map(GATE_SETTING_FIELDS.map((field) => [field.key, field]));

function requireFile(files: BoardFiles, name: string): Buffer {
  const buf = files[name];
  if (!Buffer.isBuffer(buf)) throw new Error(`Series-30 board files missing required buffer: ${name}`);
  return buf;
}

// The three files without a mode, for byte-level work that reads no layout.
function fileTriple(files: BoardFiles): Omit<BoardBuffers, 'areaCodeMode'> {
  const missing = SERIES30_CACHE_FILES.filter((name) => !Buffer.isBuffer(files[name]));
  if (missing.length) {
    throw new Error(`Series-30 board files missing: ${missing.join(', ')}`);
  }
  return {
    names: files['names.bin'],
    phone: files['phone.bin'],
    cards: files['cards.bin'],
  };
}

/** Converts a family buffer map (`names.bin`, `phone.bin`, `cards.bin`) and its area-code mode to `BoardBuffers`. */
export function toBoardBuffers(files: BoardFiles, mode: AreaCodeMode | null): BoardBuffers {
  return { ...fileTriple(files), areaCodeMode: mode };
}

/** Converts `BoardBuffers` back to a family buffer map (`names.bin`, `phone.bin`, `cards.bin`). */
export function fromBoardBuffers(board: BoardBuffers): BoardFiles {
  return {
    'names.bin': board.names,
    'phone.bin': board.phone,
    'cards.bin': board.cards,
  };
}

function series30ChangeDetails(
  before: BoardFiles, beforeMode: AreaCodeMode | null, after: BoardFiles, afterMode: AreaCodeMode | null, { allRows = false } = {},
): RecordChange[] {
  const beforeBufs = toBoardBuffers(before, beforeMode);
  const afterBufs = toBoardBuffers(after, afterMode);
  const decoded = <T,>(what: string, decode: () => T[]): T[] => {
    try { return decode(); } catch (err) { logger('history').error`Change details: ${what} not decoded: ${(err as Error).message}`; return []; }
  };
  const rows = (bufs: BoardBuffers) => decoded('residents', () => residentRows(bufs).rows);
  const label = (resident: ResidentRow) => `${resident.type} ${resident.directoryCode}${resident.name ? ` (${resident.name})` : ''}`;
  const out: RecordChange[] = diffRecords(rows(beforeBufs), rows(afterBufs), 'directoryCode', Object.keys(RESIDENT_FIELD_LABELS), label)
    .map((change) => ({ ...change, fields: change.fields.map((field) => ({ ...field, field: RESIDENT_FIELD_LABELS[field.field] })) }));
  if (!beforeBufs.names.equals(afterBufs.names)) {
    const settings = (buf: Buffer): GateSetting[] => decoded('gate settings', () => decodeGateSettings(buf));
    const changed = diffRecords(settings(beforeBufs.names), settings(afterBufs.names), 'key', ['value'], (setting) => setting);
    for (const change of changed) {
      const setting = change.label;
      const mask = (value: string) => (setting.secret && value ? '••••' : value);
      out.push({
        key: change.key,
        label: `${GATE_SETTING_CHANGE_LABEL}${setting.group}`,
        change: 'changed',
        fields: change.fields.map((field) => ({ field: setting.name, from: mask(field.from), to: mask(field.to) })),
      });
    }
  }
  if (!out.length) {
    for (const name of SERIES30_CACHE_FILES) {
      if (before[name].equals(after[name])) continue;
      const patch = diffBuffers(before[name], after[name]);
      const bytes = patch.whole ? 'layout changed' : `${patch.runs.reduce((total, run) => total + run[1].length / 2, 0)} bytes changed`;
      out.push({ key: name.replace(/\.bin$/, ''), label: name, change: 'changed', fields: [{ field: 'Other data', from: '', to: bytes }] });
    }
  }
  if (!allRows && out.length > MAX_CHANGE_DETAILS) {
    const more = out.length - MAX_CHANGE_DETAILS;
    out.length = MAX_CHANGE_DETAILS;
    out.push({ key: 'more', label: `…and ${more} more`, change: 'changed', fields: [] });
  }
  return out;
}

function buildSeries30TxMarker(buf: Buffer, prevMarker?: string | null): string | null {
  let index: number;
  let record: Buffer;
  if (hasRingTrailer(buf)) {
    const trailer = buf.subarray(buf.length - 6);
    const count = (buf.length - 6) / RECORD_SIZE;
    const next = (trailer.readUIntBE(3, 3) - 0xa0000) / RECORD_SIZE;
    if (!Number.isInteger(next) || next < 0 || next > count) return null;
    if (next === 0 && trailer[2] !== 0x99) return null;
    index = (next - 1 + count) % count;
    record = buf.subarray(index * RECORD_SIZE, (index + 1) * RECORD_SIZE);
    if (allFF(record)) return null;
  } else {
    const records: Buffer[] = [];
    for (let offset = 0; offset + RECORD_SIZE <= buf.length; offset += RECORD_SIZE) {
      const rec = buf.subarray(offset, offset + RECORD_SIZE);
      if (!allFF(rec)) records.push(rec);
    }
    if (!records.length) return null;
    record = records[records.length - 1];
    const prev = prevMarker && /^[0-9a-f]{24}$/i.test(prevMarker) ? Buffer.from(prevMarker, 'hex').readUInt16LE(0) : null;
    index = prev !== null && prev < RING_RECORDS && !/^0{24}$/.test(prevMarker!)
      ? (prev + records.length) % RING_RECORDS
      : (records.length - 1) % RING_RECORDS;
  }
  const marker = Buffer.alloc(12);
  marker.writeUInt16LE(index, 0);
  record.copy(marker, 2);
  return marker.toString('hex').toUpperCase();
}

export const series30Adapter: GateFamilyAdapter = {
  family: 'series30',
  layout: 'series30-triad',
  firmwareRange: [0x1f, 0x32],
  models: SERIES30_MODELS,
  familyRules: [],
  cacheFiles: SERIES30_CACHE_FILES,
  blockSize: BLOCK_SIZE,
  imageSizeBytes: SERIES30_IMAGE_SIZE,

  sizeOk(name: string, base: Buffer, data: Buffer): boolean {
    return data.length === base.length
      || (name === 'names.bin' && Math.abs(data.length - base.length) === NAMES_PAD_LENGTH);
  },

  settings: {
    decodeSettings(files: BoardFiles) {
      return decodeGateSettings(requireFile(files, 'names.bin'));
    },
    applySettingEdits(files: BoardFiles, changes: Record<string, unknown> | null | undefined) {
      const result = applyGateSettings(requireFile(files, 'names.bin'), changes);
      return {
        files: { ...files, 'names.bin': result.buffer },
        changed: result.changed,
        bytes: result.bytes,
        map: result.map,
      };
    },
    settingMetadataByKey(key: string) {
      const field = FIELD_BY_KEY.get(key);
      return field ? { grp: field.group, name: field.name } : undefined;
    },
  },

  directory: {
    maxEntryCodeLength: SERIES30_ENTRY_CODE_DIGITS,
    entryCodeDigits: SERIES30_ENTRY_CODE_DIGITS,
    parseDirectory(files: BoardFiles, mode: AreaCodeMode | null) {
      return residentRows(toBoardBuffers(files, mode));
    },
    decodeWorking(files: BoardFiles, mode: AreaCodeMode | null): WorkingState {
      return decodeWorking(toBoardBuffers(files, mode));
    },
    buildFiles(base: BoardFiles, baseMode: AreaCodeMode | null, state: WorkingState, opts?: FamilyBuildOptions): BoardFiles {
      return fromBoardBuffers(buildFiles(toBoardBuffers(base, baseMode), state, opts));
    },
    withPointer(base: BoardFiles, baseMode: AreaCodeMode | null, built: BoardFiles, builtMode: AreaCodeMode | null): BoardFiles {
      return fromBoardBuffers(withPointer(requireFile(base, 'names.bin'), baseMode, toBoardBuffers(built, builtMode)));
    },
    checkRoundTrip(files: BoardFiles, mode: AreaCodeMode | null, opts?: FamilyBuildOptions) {
      return checkRoundTrip(toBoardBuffers(files, mode), opts);
    },
    checkRebuild(files: BoardFiles, mode: AreaCodeMode | null, opts?: FamilyBuildOptions) {
      return checkRebuild(toBoardBuffers(files, mode), opts);
    },
    fileDifferences(a: BoardFiles, b: BoardFiles) {
      return fileDifferences(fileTriple(a), fileTriple(b));
    },
    changeDetails: series30ChangeDetails,
    unpackLocalSyncImage(image: Buffer): BoardFiles {
      return unpackFullHttpBin(image);
    },
    packLocalSyncImage(files: BoardFiles): Buffer {
      const { names, phone, cards } = fileTriple(files);
      return packFullHttpBin({ 'names.bin': names, 'phone.bin': phone, 'cards.bin': cards });
    },
    summaryCounts(files: BoardFiles, mode: AreaCodeMode | null) {
      const residentsCount = parseNamesBin(requireFile(files, 'names.bin'), mode).directory.filter((entry) => entry.name.trim() !== '').length;
      const cardsCount = parseCardsBin(requireFile(files, 'cards.bin')).length;
      return { residentsCount, cardsCount };
    },
    soapResidentCounts(files: BoardFiles, mode: AreaCodeMode | null) {
      return namesResidentCounts(requireFile(files, 'names.bin'), mode);
    },
    modeEvidence(files: BoardFiles) {
      const names = files['names.bin'];
      return Buffer.isBuffer(names) ? namesModeEvidence(names) : null;
    },
    phoneFields(raw: string, existing?: { phone?: string; areaCode?: string; keepLeadingOne?: boolean }) {
      const nanp = parseNanpPhone(raw, { keepLeadingOne: existing?.keepLeadingOne });
      if (!nanp) return null;
      const existingArea = existing?.areaCode || '';
      if (/^1\d{3}$/.test(existingArea) && existingArea.slice(1) === nanp.areaCode) {
        return { areaCode: existingArea, phone: nanp.phone };
      }
      return nanp;
    },
    generateEntryCode(taken: Iterable<string>) {
      return generateSafeEntryCode(taken, SERIES30_ENTRY_CODE_DIGITS);
    },
    portalEligible(row) {
      return row.type === 'Resident';
    },
    deviceSlotHolds() {
      return false;
    },
    grantAccessDigit(files?: BoardFiles) {
      const names = files?.['names.bin'];
      if (!Buffer.isBuffer(names)) return '9';
      try {
        return decodeGateSettings(names).find((field) => field.key === 'relay0ToneMomentary')?.value || '9';
      } catch {
        return '9';
      }
    },
  },

  transactions: {
    recordSize: RECORD_SIZE,
    parseRaw(rawHex: string, year?: number): RcvRecord {
      const parsed = parseRcvOut(Buffer.from(rawHex, 'hex'))[0];
      return year !== undefined ? { ...parsed, year } : parsed;
    },
    orderPull(buf: Buffer, pulledAt: Date = new Date()): RcvRecord[] {
      return orderRcvOut(buf, pulledAt);
    },
    decodeEvent(transaction, relayLabels) {
      return decodeRcvEvent(transaction, relayLabels);
    },
    decodeRelayNumbers(transaction) {
      return decodeRcvRelayNumbers(transaction);
    },
    hasValidDate,
    recordTime,
    formatTime(record) {
      return `${record.hour}:${String(record.minute).padStart(2, '0')} ${record.pm ? 'PM' : 'AM'}`;
    },
    hour24(record) {
      if (!Number.isInteger(record.hour) || record.hour < 0 || record.hour > 12) return null;
      return (record.hour % 12) + (record.pm ? 12 : 0);
    },
    dedupKey(raw: string) {
      return raw;
    },
    minuteRawPrefix({ month, day, minute }) {
      return `${String(month).padStart(2, '0')}${String(day).padStart(2, '0')}__${String(minute).padStart(2, '0')}`;
    },
    hiddenRawPatterns: HIDDEN_RECORD_TYPES.map((type) => `________${type.toString(16).padStart(2, '0')}%`),
    buildTxMarker: buildSeries30TxMarker,
  },

  relays: {
    maxRelays: SERIES30_MAX_RELAYS,
    builtInRelays: SERIES30_BUILT_IN_RELAYS,
    parseStatus: parseRelayStatus,
    relayLabels(_working: BoardFiles | null, prefs?: GatePrefs | null): Record<string, string> {
      const out: Record<string, string> = {};
      const raw = prefs?.relayLabels;
      if (!raw) return out;
      for (const [key, value] of Object.entries(raw)) {
        const num = Number(key);
        if (!Number.isInteger(num) || num < 0 || num >= SERIES30_MAX_RELAYS || String(num) !== key) continue;
        const trimmed = typeof value === 'string' ? value.trim() : '';
        if (trimmed) out[key] = trimmed;
      }
      return out;
    },
    openableRelays(_base, prefs, caps): number[] {
      return allOpenableRelays(prefs).filter((relay) => (relay !== 0 || caps.supportsRelay0) && relay < caps.maxRelays);
    },
    commandRelays(prefs?: GatePrefs | null): number[] {
      return commandRelaysOf(prefs);
    },
  },

  transports: {
    createTransport(gate, deps) {
      return createGateTransport({ ...gate, systemFamily: 'series30' }, { ...deps, firmwareRange: series30Adapter.firmwareRange ?? undefined });
    },
  },
};
