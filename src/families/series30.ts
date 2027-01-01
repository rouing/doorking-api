/**
 * @module src/families/series30
 *
 * `GateFamilyAdapter` for DoorKing Series-30 systems (1833 / 1834 / 1835 / 1837 / 1838).
 * Wraps the existing Series-30 binary codecs (`board-files`, `gate-settings`, `gate-state`,
 * `residents-edit`, `gate-pull`, and `transports/index`) without altering any Series-30 behavior.
 */
import { diffBuffers, diffRecords } from '../audit.ts';
import { GATE_SETTING_CHANGE_LABEL, SERIES30_MODELS } from '../board-profiles.ts';
import {
  allFF,
  BLOCK_SIZE,
  decodeRcvEvent,
  decodeRcvRelayNumbers,
  hasRingTrailer,
  hasValidDate,
  NAMES_PAD_LENGTH,
  namesDirDigits,
  namesLayout,
  namesModeEvidence,
  namesResidentCounts,
  orderRcvOut,
  packFullHttpBin,
  parseCardsBin,
  parseNamesBin,
  parseRcvOut,
  recordTime,
  residentRows,
  unpackFullHttpBin,
  type RcvRecord,
} from '../board-files.ts';
import { generateSafeEntryCode } from '../entry-codes.ts';
import { httpError } from '../errors.ts';
import {
  parseRelayStatus,
  SERIES30_BUILT_IN_RELAYS,
  SERIES30_ENTRY_CODE_DIGITS,
  SERIES30_IMAGE_SIZE,
  SERIES30_MAX_RELAYS,
} from '../gate-pull.ts';
import {
  applyGateSettings,
  decodeGateSettings,
  GATE_SETTING_FIELDS,
  type GateSetting,
} from '../gate-settings.ts';
import {
  buildFiles,
  checkRebuild,
  checkRoundTrip,
  decodeWorking,
  fileDifferences,
  RESIDENT_FIELD_LABELS,
  type WorkingState,
} from '../gate-state.ts';
import { logger } from '../logging.ts';
import { parseNanpPhone } from '../phone.ts';
import {
  addEntry,
  applyResidentEdit,
  applyShownRule,
  areaCodeUsage,
  checkName,
  deleteResident,
  emptySlots,
  findDuplicates,
  parseCardNumbers,
  removeDirectoryCode,
  tidyBoard,
  withPointer,
  type BoardBuffers,
  type EditOptions,
  type ResidentEdit,
} from '../residents-edit.ts';
import { allOpenableRelays, commandRelaysOf } from '../shared.ts';
import { createDkCloudOverlayTransport, createGateTransport } from '../transports/index.ts';
import { S30_TRANSACTIONS_SIZE, series30VerifyIgnore } from '@rouing/doorking-protocol/series30';
import { bodyText, checkEmail, toText } from '../text.ts';
import {
  isSoapConnType,
  type AreaCodeMode,
  type BoardFiles,
  type GatePrefs,
  type ResidentRow,
  type SendChange,
} from '../types.ts';
import type { DirectoryBulkAction, FamilyBuildOptions, GateFamilyAdapter } from './types.ts';

const SERIES30_CACHE_FILES = ['names.bin', 'phone.bin', 'cards.bin'] as const;
const RECORD_SIZE = 10;
const RING_RECORDS = 10000;
const MAX_CHANGE_DETAILS = 200;
// Record types (byte 4) DoorKing32 does not show (FUN_0053ebd0).
const HIDDEN_RECORD_TYPES = [0x03, 0x1f];

const FIELD_BY_KEY = new Map(GATE_SETTING_FIELDS.map((field) => [field.key, field]));
const EDITABLE_KEYS = new Set(
  GATE_SETTING_FIELDS.filter((field) => field.editable && !field.secret).map((field) => field.key),
);
const TONE_NAMES: Record<string, string> = {
  ToneMomentary: 'Momentary',
  ToneHold: 'Hold',
  ToneRelease: 'Release',
  ToneHold1Hr: 'Hold 1 Hr',
};

// Throws HTTP 409 when a tone-open digit is assigned to more than one active relay 0-2 tone (skipping Tracker command relays).
function validateRelayToneEdits30(
  files: BoardFiles,
  changedKeys: Iterable<string>,
  opts?: { commandRelays?: number[] },
): void {
  if (![...changedKeys].some((key) => /^relay\dTone/.test(key))) return;
  const skip = opts?.commandRelays ?? [];
  const uses = new Map<string, string[]>();
  for (const setting of decodeGateSettings(requireFile(files, 'names.bin'))) {
    const match = /^relay(\d)(Tone\w+)$/.exec(setting.key);
    if (!match || !setting.value || skip.includes(Number(match[1]))) continue;
    const toneKey = match[2] ?? '';
    uses.set(setting.value, [
      ...(uses.get(setting.value) || []),
      `Relay ${match[1]} ${TONE_NAMES[toneKey] || toneKey}`,
    ]);
  }
  const clash = [...uses]
    .filter(([, list]) => list.length > 1)
    .map(([code, list]) => `${code} (${list.join(', ')})`);
  if (clash.length) {
    throw httpError(
      `Each tone-open digit can be used only once. Used more than once: ${clash.join('; ')}`,
      409,
    );
  }
}

function requireFile(files: BoardFiles, name: string): Buffer {
  const buf = files[name];
  if (!Buffer.isBuffer(buf))
    throw new Error(`Series-30 board files missing required buffer: ${name}`);
  return buf;
}

// The three files without a mode, for byte-level work that reads no layout.
function fileTriple(files: BoardFiles): Omit<BoardBuffers, 'areaCodeMode'> {
  const missing = SERIES30_CACHE_FILES.filter((name) => !Buffer.isBuffer(files[name]));
  if (missing.length) {
    throw new Error(`Series-30 board files missing: ${missing.join(', ')}`);
  }
  return {
    names: requireFile(files, 'names.bin'),
    phone: requireFile(files, 'phone.bin'),
    cards: requireFile(files, 'cards.bin'),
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
  before: BoardFiles,
  beforeMode: AreaCodeMode | null,
  after: BoardFiles,
  afterMode: AreaCodeMode | null,
  { allRows = false } = {},
): SendChange[] {
  const beforeBufs = toBoardBuffers(before, beforeMode);
  const afterBufs = toBoardBuffers(after, afterMode);
  const decoded = <T>(what: string, decode: () => T[]): T[] => {
    try {
      return decode();
    } catch (err) {
      logger('history').error`Change details: ${what} not decoded: ${(err as Error).message}`;
      return [];
    }
  };
  const rows = (bufs: BoardBuffers) => decoded('residents', () => residentRows(bufs).rows);
  const label = (resident: ResidentRow) =>
    `${resident.type} ${resident.directoryCode}${resident.name ? ` (${resident.name})` : ''}`;
  const out: SendChange[] = diffRecords(
    rows(beforeBufs),
    rows(afterBufs),
    'directoryCode',
    Object.keys(RESIDENT_FIELD_LABELS),
    label,
  ).map((change) => ({
    ...change,
    fields: change.fields.map((field) => ({
      ...field,
      fieldKey: field.field,
      field: RESIDENT_FIELD_LABELS[field.field] ?? field.field,
    })),
  }));
  const layoutFields = decoded('layout', () => {
    const beforeLayout = {
      dirDigits: namesDirDigits(beforeBufs.names),
      areaCodeMode: namesLayout(beforeBufs.names, beforeBufs.areaCodeMode).areaCodeMode,
      areaCodes: parseNamesBin(beforeBufs.names, beforeBufs.areaCodeMode).areaCodes,
    };
    const afterLayout = {
      dirDigits: namesDirDigits(afterBufs.names),
      areaCodeMode: namesLayout(afterBufs.names, afterBufs.areaCodeMode).areaCodeMode,
      areaCodes: parseNamesBin(afterBufs.names, afterBufs.areaCodeMode).areaCodes,
    };
    const fields: SendChange['fields'] = [];
    if (beforeLayout.areaCodeMode !== afterLayout.areaCodeMode) {
      fields.push({
        field: 'Area-code mode',
        fieldKey: 'areaCodeMode',
        from: String(beforeLayout.areaCodeMode),
        to: String(afterLayout.areaCodeMode),
      });
    }
    if (beforeLayout.dirDigits !== afterLayout.dirDigits) {
      fields.push({
        field: 'Directory code digits',
        fieldKey: 'dirDigits',
        from: String(beforeLayout.dirDigits),
        to: String(afterLayout.dirDigits),
      });
    }
    const beforeCodes = beforeLayout.areaCodes.filter(Boolean).sort().join(', ');
    const afterCodes = afterLayout.areaCodes.filter(Boolean).sort().join(', ');
    if (beforeCodes !== afterCodes) {
      fields.push({
        field: 'Area-code table',
        fieldKey: 'areaCodes',
        from: beforeCodes,
        to: afterCodes,
      });
    }
    return fields;
  });
  if (layoutFields.length) {
    out.push({ key: 'layout', label: 'Layout', change: 'changed', fields: layoutFields });
  }
  if (!beforeBufs.names.equals(afterBufs.names)) {
    const settings = (buf: Buffer): GateSetting[] =>
      decoded('gate settings', () => decodeGateSettings(buf));
    const changed = diffRecords(
      settings(beforeBufs.names),
      settings(afterBufs.names),
      'key',
      ['value'],
      (setting) => setting,
    );
    for (const change of changed) {
      const setting = change.label;
      const mask = (value: string) => (setting.secret && value ? '••••' : value);
      out.push({
        key: change.key,
        label: `${GATE_SETTING_CHANGE_LABEL}${setting.group}`,
        change: 'changed',
        fields: change.fields.map((field) => ({
          field: setting.name,
          from: mask(field.from),
          to: mask(field.to),
          fieldKey: setting.key,
          secret: Boolean(setting.secret),
        })),
      });
    }
  }
  if (!out.length) {
    for (const name of SERIES30_CACHE_FILES) {
      const prevBuf = before[name];
      const nextBuf = after[name];
      if (!prevBuf || !nextBuf || prevBuf.equals(nextBuf)) continue;
      const patch = diffBuffers(prevBuf, nextBuf);
      const bytes = patch.whole
        ? 'layout changed'
        : `${patch.runs.reduce((total, run) => total + run[1].length / 2, 0)} bytes changed`;
      out.push({
        key: name.replace(/\.bin$/, ''),
        label: name,
        change: 'changed',
        fields: [{ field: 'Other data', from: '', to: bytes }],
      });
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
    const last = records[records.length - 1];
    if (!last) return null;
    record = last;
    const prev =
      prevMarker && /^[0-9a-f]{24}$/i.test(prevMarker)
        ? Buffer.from(prevMarker, 'hex').readUInt16LE(0)
        : null;
    index =
      prev !== null &&
      prev < RING_RECORDS &&
      typeof prevMarker === 'string' &&
      !/^0{24}$/.test(prevMarker)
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
    return (
      data.length === base.length ||
      (name === 'names.bin' && Math.abs(data.length - base.length) === NAMES_PAD_LENGTH)
    );
  },

  settings: {
    editableKeys: EDITABLE_KEYS,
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
    validateToneEdits(files, changes, opts) {
      validateRelayToneEdits30(files, changes, opts);
    },
    settingMetadataByKey(key: string) {
      const field = FIELD_BY_KEY.get(key);
      return field ? { grp: field.group, name: field.name } : undefined;
    },
  },

  directory: createSeries30DirectoryCodec(true),

  transactions: {
    recordSize: RECORD_SIZE,
    parseRaw(rawHex: string, year?: number): RcvRecord {
      const parsed = parseRcvOut(Buffer.from(rawHex, 'hex'))[0];
      if (!parsed) throw new Error('Invalid Series-30 transaction record');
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
    hiddenRawPatterns: HIDDEN_RECORD_TYPES.map(
      (type) => `________${type.toString(16).padStart(2, '0')}%`,
    ),
    localSyncFileName: 'rcv_out.bin',
    localSyncImageSize: S30_TRANSACTIONS_SIZE,
    validateLocalSyncBuffer(buf) {
      if (!hasRingTrailer(buf)) {
        throw httpError('rcvOutB64 must end with a valid TMP.BIN ring-buffer trailer', 400);
      }
    },
    buildTxMarker: buildSeries30TxMarker,
  },

  relays: {
    maxRelays: SERIES30_MAX_RELAYS,
    builtInRelays: SERIES30_BUILT_IN_RELAYS,
    labelsNeedWorkingFiles: false,
    openableNeedsBaseFile: null,
    parseStatus: parseRelayStatus,
    relayLabels(_working: BoardFiles | null, prefs?: GatePrefs | null): Record<string, string> {
      const out: Record<string, string> = {};
      const raw = prefs?.relayLabels;
      if (!raw) return out;
      for (const [key, value] of Object.entries(raw)) {
        const num = Number(key);
        if (!Number.isInteger(num) || num < 0 || num >= SERIES30_MAX_RELAYS || String(num) !== key)
          continue;
        const trimmed = typeof value === 'string' ? value.trim() : '';
        if (trimmed) out[key] = trimmed;
      }
      return out;
    },
    openableRelays(_base, prefs, caps): number[] {
      return allOpenableRelays(prefs).filter(
        (relay) => (relay !== 0 || caps.supportsRelay0) && relay < caps.maxRelays,
      );
    },
    commandRelays(prefs?: GatePrefs | null): number[] {
      return commandRelaysOf(prefs);
    },
  },

  transports: {
    createTransport(gate, deps) {
      const inner = createGateTransport(
        { ...gate, systemFamily: 'series30' },
        { ...deps, firmwareRange: series30Adapter.firmwareRange ?? undefined },
      );
      if (gate.dkCloudEnabled && isSoapConnType(gate.connType)) {
        return createDkCloudOverlayTransport(gate, inner, deps.dkCloud);
      }
      return inner;
    },
    localSyncVerifyIgnore(firmware) {
      return series30VerifyIgnore(firmware);
    },
  },
};

const scalarField = (value: unknown): string | null =>
  typeof value === 'string' || typeof value === 'number'
    ? toText(value)
    : value === null || value === undefined
      ? ''
      : null;
const normFieldDigits = (value: unknown): string | null => {
  const text = scalarField(value);
  return text === null ? null : text.replace(/\D/g, '');
};

function fieldMatchesRow(key: string, value: unknown, row: ResidentRow): boolean {
  switch (key) {
    case 'name': {
      const text = scalarField(value);
      return text !== null && text.trimEnd() === row.name.trimEnd();
    }
    case 'vendor':
      return typeof value === 'boolean' && value === (row.type === 'Vendor');
    case 'hidden':
      return typeof value === 'boolean' && value === row.hidden;
    case 'areaCode':
    case 'entryCode': {
      const incoming = normFieldDigits(value);
      return incoming !== null && incoming === normFieldDigits(row[key]);
    }
    case 'phone': {
      if (/[a-f]/i.test(row.phone)) {
        const text = scalarField(value);
        return text !== null && text.trim() === row.phone;
      }
      const incoming = normFieldDigits(value);
      return incoming !== null && incoming === normFieldDigits(row.phone);
    }
    case 'securityLevel':
    case 'elevatorRef':
    case 'floor': {
      const text = scalarField(value);
      return text !== null && text.trim() === String(row[key]);
    }
    case 'cards': {
      const incoming = parseCardNumbers(value);
      const current = parseCardNumbers(row.cards);
      return incoming.size === current.size && [...incoming].every((card) => current.has(card));
    }
    default:
      return false;
  }
}

/**
 * Whether a diffed update touches a field that governs the directory shown bit (`0x20`).
 * Existing gate-shown entries (even without a phone number) keep their flag unless this edit
 * explicitly changes `hidden`, clears `name` (after 15-byte truncation) or `phone`, or sets `vendor` truthy.
 */
function editAffectsShown(fields: Record<string, unknown>): boolean {
  if ('hidden' in fields) return true;
  if (fields.vendor) return true;
  if ('name' in fields && bodyText(fields.name, 'name').slice(0, 15).trim() === '') return true;
  if ('phone' in fields && (normFieldDigits(fields.phone) ?? '') === '') return true;
  return false;
}

function editExisting(
  bufs: BoardBuffers,
  code: string,
  fields: Record<string, unknown>,
  opts: EditOptions,
): BoardBuffers {
  const edited = applyResidentEdit(
    bufs,
    { ...(fields as Omit<ResidentEdit, 'directoryCode'>), directoryCode: code },
    opts,
  );
  return editAffectsShown(fields) ? applyShownRule(edited, code, { preserveHidden: true }) : edited;
}

function changedFields(
  row: ResidentRow,
  rawFields: Record<string, unknown>,
): Record<string, unknown> {
  const accessKeys = (['securityLevel', 'elevatorRef'] as const).filter(
    (key) => key in rawFields && rawFields[key] !== undefined,
  );
  // Elevator 0 cannot be set by a user and only decodes from 0xFF, so solo securityLevel: 0 revokes to 0x00.
  const explicitRevokeUnset =
    row.elevatorRef === 0 && accessKeys.length === 1 && accessKeys[0] === 'securityLevel';
  const keepAccess =
    explicitRevokeUnset ||
    (accessKeys.length > 0 &&
      !accessKeys.every((key) => fieldMatchesRow(key, rawFields[key], row)));
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(rawFields)) {
    if (key === 'directoryCode' || value === undefined) continue;
    if (key === 'securityLevel' || key === 'elevatorRef') {
      if (keepAccess) out[key] = value;
      continue;
    }
    if (fieldMatchesRow(key, value, row)) continue;
    out[key] = value;
  }
  return out;
}

/**
 * Builds the Series-30 directory codec with explicit control over adopting ownerless
 * (`0xFFFF`) card records. Series 4E passes `false` to preserve its existing 409 behavior.
 */
export function createSeries30DirectoryCodec(
  adoptUnassignedCards: boolean,
): GateFamilyAdapter['directory'] {
  return {
    maxEntryCodeLength: SERIES30_ENTRY_CODE_DIGITS,
    entryCodeDigits: SERIES30_ENTRY_CODE_DIGITS,
    parseDirectory(files: BoardFiles, mode: AreaCodeMode | null) {
      return residentRows(toBoardBuffers(files, mode));
    },
    decodeWorking(files: BoardFiles, mode: AreaCodeMode | null): WorkingState {
      return decodeWorking(toBoardBuffers(files, mode));
    },
    buildFiles(
      base: BoardFiles,
      baseMode: AreaCodeMode | null,
      state: WorkingState,
      opts?: FamilyBuildOptions,
    ): BoardFiles {
      return fromBoardBuffers(buildFiles(toBoardBuffers(base, baseMode), state, opts));
    },
    withPointer(
      base: BoardFiles,
      baseMode: AreaCodeMode | null,
      built: BoardFiles,
      builtMode: AreaCodeMode | null,
    ): BoardFiles {
      return fromBoardBuffers(
        withPointer(requireFile(base, 'names.bin'), baseMode, toBoardBuffers(built, builtMode)),
      );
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
      const residentsCount = parseNamesBin(requireFile(files, 'names.bin'), mode).directory.filter(
        (entry) => entry.name.trim() !== '',
      ).length;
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
    phoneFields(
      raw: string,
      existing?: { phone?: string; areaCode?: string; keepLeadingOne?: boolean },
    ) {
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
    needsWorkingDirDigits: true,
    portalEligibility: {
      hasDeviceOnlySlots: false,
      isBindableKey() {
        return true;
      },
      isRowEligible(row) {
        return row.type === 'Resident';
      },
    },
    validatePortalPhonePayload(_unit, rawPayload) {
      return rawPayload;
    },
    deviceSlotHolds() {
      return false;
    },
    grantAccessDigit(files?: BoardFiles) {
      const names = files?.['names.bin'];
      if (!Buffer.isBuffer(names)) return '9';
      try {
        return (
          decodeGateSettings(names).find((field) => field.key === 'relay0ToneMomentary')?.value ||
          '9'
        );
      } catch {
        return '9';
      }
    },
    findDuplicates(files, mode) {
      return findDuplicates(toBoardBuffers(files, mode));
    },
    editorSnapshot(files, mode) {
      const bufs = toBoardBuffers(files, mode);
      const { rows, unassignedCards } = residentRows(bufs);
      return {
        rows,
        unassignedCards,
        areaCodes: areaCodeUsage(bufs.names, bufs.phone, bufs.areaCodeMode),
        emptyCodes: emptySlots(bufs.names, bufs.areaCodeMode),
        dirDigits: namesDirDigits(bufs.names),
        duplicates: findDuplicates(bufs),
        grantAccessDigit: this.grantAccessDigit(files),
      };
    },
    canonicalCode(raw, opts) {
      return raw.trim().padStart(opts?.dirDigits ?? 3, '0');
    },
    matchResidentRow(files, mode, rawCode) {
      const target = rawCode.padStart(namesDirDigits(requireFile(files, 'names.bin')), '0');
      const row = residentRows(toBoardBuffers(files, mode)).rows.find(
        (candidate) => candidate.directoryCode === target,
      );
      return { code: target, row };
    },
    validateCreateBody(body) {
      const isVendor =
        body.vendor === true || bodyText(body.type, 'type').toLowerCase() === 'vendor';
      if (!isVendor && body.email !== undefined) checkEmail(body.email);
      const previewCode = bodyText(body.directoryCode, 'directoryCode').trim();
      return { previewSummary: `Added ${isVendor ? 'vendor' : 'resident'} ${previewCode}`.trim() };
    },
    createResident(files, mode, body, opts) {
      const isVendor =
        body.vendor === true || bodyText(body.type, 'type').toLowerCase() === 'vendor';
      checkName(body.name);
      const { email: _email, portalEnabled: _portal, type: _type, ...fields } = body;
      const preserveHidden = typeof body.hidden === 'boolean';
      const beforeBufs = toBoardBuffers(files, mode);
      const afterBufs = tidyBoard(
        applyShownRule(
          addEntry(
            beforeBufs,
            { ...(fields as ResidentEdit), vendor: isVendor },
            { ...opts, adoptUnassignedCards },
          ),
          bodyText(body.directoryCode, 'directoryCode'),
          { preserveHidden },
        ),
        beforeBufs,
      );
      const createdCode = bodyText(body.directoryCode, 'directoryCode')
        .replace(/\D/g, '')
        .padStart(namesDirDigits(afterBufs.names), '0');
      const summary = `Added ${isVendor ? 'vendor' : 'resident'} ${createdCode}`.trim();
      return {
        files: fromBoardBuffers(afterBufs),
        mode: afterBufs.areaCodeMode,
        createdCode,
        portalEligible: !isVendor && Boolean(createdCode),
        summary,
        profileFields: fields,
      };
    },
    validateUpdateBody(body) {
      if ('name' in body) checkName(body.name);
    },
    updateResident(files, mode, code, fields, opts) {
      const beforeBufs = toBoardBuffers(files, mode);
      const paddedCode = code.padStart(namesDirDigits(beforeBufs.names), '0');
      const existingRow = residentRows(beforeBufs).rows.find((r) => r.directoryCode === paddedCode);
      const effectiveFields = existingRow ? changedFields(existingRow, fields) : fields;
      if (
        existingRow &&
        existingRow.entryOffset !== null &&
        Object.keys(effectiveFields).length === 0
      ) {
        return { files, mode };
      }
      const afterShown = editExisting(beforeBufs, code, effectiveFields, {
        ...opts,
        adoptUnassignedCards,
      });
      const afterBufs = tidyBoard(afterShown, beforeBufs);
      return { files: fromBoardBuffers(afterBufs), mode: afterBufs.areaCodeMode };
    },
    deleteResident(files, mode, code) {
      const beforeBufs = toBoardBuffers(files, mode);
      const afterBufs = tidyBoard(deleteResident(beforeBufs, code), beforeBufs);
      return { files: fromBoardBuffers(afterBufs), mode: afterBufs.areaCodeMode };
    },
    removeDirectoryCode(files, mode, code) {
      const beforeBufs = toBoardBuffers(files, mode);
      const afterBufs = tidyBoard(removeDirectoryCode(beforeBufs, code), beforeBufs);
      return { files: fromBoardBuffers(afterBufs), mode: afterBufs.areaCodeMode };
    },
    bulkResidents(files, mode, action, rawCodes, { securityLevel, editOpts }) {
      const beforeBufs = toBoardBuffers(files, mode);
      const digits = namesDirDigits(beforeBufs.names);
      const codes = [
        ...new Set(rawCodes.map((c) => bodyText(c, 'directoryCode').trim().padStart(digits, '0'))),
      ];
      const handlers: Record<
        DirectoryBulkAction,
        (bufs: BoardBuffers, code: string) => BoardBuffers
      > = {
        setSecurityLevel: (bufs, code) =>
          applyResidentEdit(bufs, { directoryCode: code, securityLevel }, editOpts),
        delete: (bufs, code) => deleteResident(bufs, code),
        removeCode: (bufs, code) => removeDirectoryCode(bufs, code),
      };
      const applyAction = handlers[action];
      const afterBufs = tidyBoard(
        codes.reduce((cur, code) => applyAction(cur, code), beforeBufs),
        beforeBufs,
      );
      const summary =
        action === 'setSecurityLevel'
          ? `Bulk set security level ${securityLevel} on ${codes.length} entries`
          : action === 'delete'
            ? `Bulk deleted ${codes.length} entries`
            : `Bulk removed ${codes.length} directory codes`;
      return {
        files: fromBoardBuffers(afterBufs),
        mode: afterBufs.areaCodeMode,
        codes,
        summary,
        ...(action === 'setSecurityLevel' && { profileFields: { securityLevel } }),
      };
    },
    importResidents(files, mode, rawRows, { editOpts, checkProfileRefusal }) {
      const before = toBoardBuffers(files, mode);
      const digits = namesDirDigits(before.names);
      const existingByCode = new Map(
        residentRows(before)
          .rows.filter((r) => r.name || r.phone || r.entryCode || r.cards.length)
          .map((r) => [r.directoryCode, r]),
      );
      let simulated: BoardBuffers = {
        names: Buffer.from(before.names),
        phone: Buffer.from(before.phone),
        cards: Buffer.from(before.cards),
        areaCodeMode: before.areaCodeMode,
      };
      const rowEditOpts = { ...editOpts, adoptUnassignedCards };
      const editedCodes = new Set<string>();
      let added = 0;
      let updated = 0;
      const errors: { row: number; directoryCode: string; error: string }[] = [];
      const notesToSave: [string, string][] = [];

      for (const [index, raw] of rawRows.entries()) {
        const item = (raw && typeof raw === 'object' ? raw : {}) as ResidentEdit & {
          note?: unknown;
        };
        const rawCode = bodyText(item.directoryCode, 'directoryCode').trim();
        const code = rawCode ? rawCode.padStart(digits, '0') : '';
        try {
          if (!code) throw httpError('Directory code is required');
          if ('name' in item && item.name !== undefined) checkName(item.name);
          const { note, ...rawFields } = item;
          const existingRow = editedCodes.has(code)
            ? residentRows(simulated).rows.find((r) => r.directoryCode === code)
            : existingByCode.get(code);
          const isNew = !existingRow;
          if (isNew) checkName(item.name);
          const fields = existingRow
            ? changedFields(existingRow, rawFields)
            : Object.fromEntries(
                Object.entries(rawFields).filter(
                  ([key, value]) => key !== 'directoryCode' && value !== undefined,
                ),
              );
          let next: BoardBuffers;
          if (isNew) {
            next = applyShownRule(
              addEntry(
                simulated,
                { ...(fields as ResidentEdit), directoryCode: code },
                rowEditOpts,
              ),
              code,
              { preserveHidden: typeof fields.hidden === 'boolean' },
            );
          } else if (existingRow.entryOffset !== null && Object.keys(fields).length === 0) {
            next = simulated;
          } else {
            next = editExisting(simulated, code, fields, rowEditOpts);
          }
          const refusal = checkProfileRefusal?.(simulated, next, fields);
          if (refusal) throw httpError(refusal, 409);
          simulated = next;
          editedCodes.add(code);
          if (isNew) {
            added++;
          } else {
            updated++;
          }
          if (typeof note === 'string' && note.trim()) notesToSave.push([code, note]);
        } catch (err) {
          errors.push({ row: index + 1, directoryCode: code, error: (err as Error).message });
        }
      }
      const tidied = tidyBoard(simulated, before);
      return {
        files: fromBoardBuffers(tidied),
        mode: tidied.areaCodeMode,
        added,
        updated,
        errors,
        notesToSave,
      };
    },
  };
}
