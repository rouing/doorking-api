/**
 * @module src/families/series1812
 *
 * `GateFamilyAdapter` for DoorKing 1812 Access Plus systems (4-digit handshake system ID, `1971` on known boards;
 * other IDs log a warning while compatibility code `AA` is required).
 * Delegates settings, 100-slot directory/devices, `RCV_OUT.BIN` transactions, and board relay
 * labels to `board-1812.ts`, `board-1812-events.ts`, `settings-1812.ts`, and `residents-1812.ts`.
 * Delegates live relay parsing and transports to `gate-pull.ts` and `transports/index.ts`.
 */
import { diffBuffers, diffRecords } from '../audit.ts';
import { generateSafeEntryCode } from '../entry-codes.ts';
import {
  allBytesEqual,
  applyExtraBytes1812,
  assertData1812,
  checkRebuild1812,
  checkRoundTrip1812,
  DATA1812_BLOCK_SIZE,
  DATA1812_FILE,
  DATA1812_FILL_BYTE,
  DATA1812_SIZE,
  decodeCellPass1812,
  decodeMasterCode1812,
  diffBuffers1812,
  DSL_PASSWORD_OFFSET,
  DSL_PASSWORD_SIZE,
  encodeMasterCode1812,
  extraBytes1812,
  MASTER_CODE_OFFSET,
  MASTER_CODE_SIZE,
  maxRelaysFromData1812,
  PASSWORD_OFFSET,
  PASSWORD_SIZE,
  readAscii1812,
  RELAY_COUNT,
  RELAY_MOMENTARY_OFF,
  RELAY_NAME_SIZE,
  RELAY_STRIDE,
  RELAYS_OFFSET,
  RESIDENT_DIR_CODE_OFF,
  RESIDENT_DIR_SLOTS,
  RESIDENT_PHONE_OFF,
  RESIDENT_SLOT_COUNT,
  SERIES1812_BUILT_IN_RELAYS,
  SERIES1812_ENTRY_CODE_DIGITS,
  SERIES1812_IMAGE_SIZE,
  SERIES1812_MAX_RELAYS,
  scalarInputText1812,
  slotOffset1812,
} from '../board-1812.ts';
import {
  buildTxMarker1812,
  dedupKey1812,
  decodeRcv1812Event,
  decodeRcv1812RelayNumbers,
  formatTime1812,
  hasValidDate1812,
  hour241812,
  minuteRawPrefix1812,
  orderRcvOut1812,
  parseRcv1812Raw,
  RCV_1812_FILE_SIZE,
  RCV_1812_HEADER_SIZE,
  RCV_1812_RECORD_SIZE,
  RCV_1812_RING_RECORDS,
  recordTime1812,
} from '../board-1812-events.ts';
import { GATE_SETTING_CHANGE_LABEL } from '../board-profiles.ts';
import { httpError } from '../errors.ts';
import { parseRelayStatus1812 } from '../gate-pull.ts';
import { logger } from '../logging.ts';
import { noteKey, checkEmail } from '../text.ts';
import { createSeries1812Transport } from '../transports/index.ts';
import { series1812VerifyIgnore } from '@rouing/doorking-protocol/series1812';
import {
  addEntry1812,
  applyResidentEdit1812,
  deleteResident1812,
  deviceSlotHolds1812,
  emptySlots1812,
  findDuplicates1812,
  isPortalBindableKey1812,
  isSlotEmpty1812,
  parseSlotKey1812,
  portalEligible1812,
  residentCounts1812,
  residentRows1812,
  slotKey1812,
  validatePortalPhonePayload1812,
  workingResidents1812,
  type ResidentEdit1812,
} from '../residents-1812.ts';
import {
  applySettings1812,
  decodeSettings1812,
  decodeWorkingSettings1812,
  SECRET_SETTING_KEYS_1812,
  settingFields1812,
  settingMetadataByKey1812,
  validateRelayToneEdits1812,
} from '../settings-1812.ts';
import type { AreaCodeMode, BoardFiles, BoardInfo, ResidentRow, SendChange } from '../types.ts';
import type { RoundTripProblem, WorkingState } from '../gate-state.ts';
import type {
  FamilyBuildOptions,
  FamilyRebuildResult,
  FamilyRoundTripResult,
  GateFamilyAdapter,
} from './types.ts';

const SERIES1812_CACHE_FILES = [DATA1812_FILE] as const;
const SETTING_FIELDS_1812 = settingFields1812();
const EDITABLE_KEYS_1812 = new Set(
  SETTING_FIELDS_1812.filter((field) => field.editable && !field.secret).map((field) => field.key),
);
const SERIES1812_MAX_ENTRY_CODE_LENGTH = 8;
const MAX_CHANGE_DETAILS = 200;
const FIELD_META_BY_KEY = new Map(SETTING_FIELDS_1812.map((field) => [field.key, field]));
const SECRET_SLICES_1812 = [
  { key: 'masterCode', offset: MASTER_CODE_OFFSET, size: MASTER_CODE_SIZE },
  { key: 'password', offset: PASSWORD_OFFSET, size: PASSWORD_SIZE },
  { key: 'dslPassword', offset: DSL_PASSWORD_OFFSET, size: DSL_PASSWORD_SIZE },
].map((slice) => ({
  ...slice,
  group: FIELD_META_BY_KEY.get(slice.key)?.group ?? 'General',
  name: FIELD_META_BY_KEY.get(slice.key)?.name ?? slice.key,
}));

const SECRET_KEYS = new Set<string>(SECRET_SETTING_KEYS_1812);

export const RESIDENT_1812_FIELD_LABELS: Record<string, string> = {
  name: 'Name',
  phone: 'Phone',
  devType: 'Device type',
  deviceNumber: 'Device number',
  entryCode: 'Entry code',
  timeZones: 'Time zones',
  relayMode: 'Relay mode',
};

function requireData1812(files: BoardFiles): Buffer {
  const buf = files[DATA1812_FILE];
  if (!Buffer.isBuffer(buf)) throw new Error(`Missing required buffer: ${DATA1812_FILE}`);
  assertData1812(buf);
  return buf;
}

const previewSlotText1812 = (raw: unknown): string =>
  typeof raw === 'string' || typeof raw === 'number' ? String(raw).trim() : '';

function parseExplicitSlot1812(input: {
  slotIndex?: unknown;
  directoryCode?: unknown;
}): number | null {
  if (input.slotIndex !== undefined && input.slotIndex !== null && input.slotIndex !== '') {
    return parseSlotKey1812(
      typeof input.slotIndex === 'number'
        ? input.slotIndex
        : scalarInputText1812(input.slotIndex, 'Slot index'),
    );
  }
  if (
    input.directoryCode !== undefined &&
    input.directoryCode !== null &&
    input.directoryCode !== ''
  ) {
    return parseSlotKey1812(
      typeof input.directoryCode === 'number'
        ? input.directoryCode
        : scalarInputText1812(input.directoryCode, 'Directory code'),
    );
  }
  return null;
}

// Extracts write-only `password` / `dslPassword` values that differ between `base` and `want`.
function extractWorkingSecrets1812(
  base: BoardFiles,
  want: BoardFiles,
): Record<string, string> | null {
  const baseData = requireData1812(base);
  const wantData = requireData1812(want);
  const out: Record<string, string> = {};
  if (
    !baseData
      .subarray(PASSWORD_OFFSET, PASSWORD_OFFSET + PASSWORD_SIZE)
      .equals(wantData.subarray(PASSWORD_OFFSET, PASSWORD_OFFSET + PASSWORD_SIZE))
  ) {
    out.password = readAscii1812(wantData, PASSWORD_OFFSET, PASSWORD_SIZE);
  }
  if (
    !baseData
      .subarray(DSL_PASSWORD_OFFSET, DSL_PASSWORD_OFFSET + DSL_PASSWORD_SIZE)
      .equals(wantData.subarray(DSL_PASSWORD_OFFSET, DSL_PASSWORD_OFFSET + DSL_PASSWORD_SIZE))
  ) {
    out.dslPassword = decodeCellPass1812(
      readAscii1812(wantData, DSL_PASSWORD_OFFSET, DSL_PASSWORD_SIZE),
    );
  }
  return Object.keys(out).length ? out : null;
}

// Extracts non-0xFF secret fields from a full `data1812.bin` image for round-trip/rebuild checks.
function extractCheckSecrets(data: Buffer): {
  secrets: Record<string, string>;
  ffPassword: boolean;
  ffDslPassword: boolean;
} {
  const secrets: Record<string, string> = {};
  const ffPassword = allBytesEqual(
    data,
    PASSWORD_OFFSET,
    PASSWORD_OFFSET + PASSWORD_SIZE,
    DATA1812_FILL_BYTE,
  );
  if (!ffPassword) secrets.password = readAscii1812(data, PASSWORD_OFFSET, PASSWORD_SIZE);
  const ffDslPassword = allBytesEqual(
    data,
    DSL_PASSWORD_OFFSET,
    DSL_PASSWORD_OFFSET + DSL_PASSWORD_SIZE,
    DATA1812_FILL_BYTE,
  );
  if (!ffDslPassword)
    secrets.dslPassword = decodeCellPass1812(
      readAscii1812(data, DSL_PASSWORD_OFFSET, DSL_PASSWORD_SIZE),
    );
  return { secrets, ffPassword, ffDslPassword };
}

function decodeWorking1812(files: BoardFiles): WorkingState {
  const data = requireData1812(files);
  const { residents } = workingResidents1812(data);
  const settings = decodeWorkingSettings1812(files);
  return {
    systemFamily: 'series1812',
    dirDigits: 2,
    areaCodeMode: 255,
    areaCodes: [],
    middlePointer: '',
    residents,
    cards: [],
    settings,
    extra: extraBytes1812(data),
    sizes: { [DATA1812_FILE]: data.length },
  };
}

// Builds a 6,144-byte `data1812.bin` from `base`, `WorkingState`, and optional `masterCode` / `secrets` overlays.
function buildData1812(base: Buffer, state: WorkingState, opts?: FamilyBuildOptions): Buffer {
  assertData1812(base);
  let out: Buffer = Buffer.from(base);

  const nonSecretChanges: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(state.settings ?? {})) {
    if (SECRET_KEYS.has(key) || !EDITABLE_KEYS_1812.has(key)) continue;
    nonSecretChanges[key] = value;
  }
  if (Object.keys(nonSecretChanges).length) {
    out = requireData1812(
      applySettings1812({ [DATA1812_FILE]: out }, nonSecretChanges, undefined, {
        skipValidation: true,
      }).files,
    );
  }

  const secretChanges: Record<string, unknown> = {};
  if (opts?.secrets?.password !== undefined) secretChanges.password = opts.secrets.password;
  if (opts?.secrets?.dslPassword !== undefined)
    secretChanges.dslPassword = opts.secrets.dslPassword;
  if (Object.keys(secretChanges).length) {
    out = requireData1812(
      applySettings1812({ [DATA1812_FILE]: out }, secretChanges, undefined, {
        skipValidation: true,
      }).files,
    );
  }

  if (opts?.masterCode !== undefined && opts.masterCode !== '') {
    encodeMasterCode1812(out, opts.masterCode);
  }

  const wanted = new Map<number, WorkingState['residents'][number]>();
  for (const resident of state.residents ?? []) {
    const slot = resident.slotIndex ?? parseSlotKey1812(resident.directoryCode);
    wanted.set(slot, resident);
  }

  // Clear all populated slots before extra so stale-slot bytes never overwrite newly added residents.
  for (let slot = 0; slot < RESIDENT_SLOT_COUNT; slot++) {
    if (!isSlotEmpty1812(out, slot)) out = deleteResident1812(out, slot);
  }
  applyExtraBytes1812(out, state.extra);
  const orderedSlots = [...wanted.keys()].sort((a, b) => a - b);
  for (const slot of orderedSlots) {
    const r = wanted.get(slot);
    if (!r) continue;
    out = addEntry1812(
      out,
      {
        slotIndex: slot,
        name: r.name,
        phone: r.phone,
        devType: r.devType ?? '',
        deviceNumber: r.deviceNumber ?? r.entryCode ?? '',
        entryCode: r.entryCode,
        timeZones: r.timeZones ?? [],
        relayMode: r.relayMode ?? 'momentary',
      },
      { allowDuplicateDevices: true },
    );
    if (slot < RESIDENT_DIR_SLOTS && r.dirCodeByte !== undefined) {
      out[slotOffset1812(slot) + RESIDENT_DIR_CODE_OFF] = r.dirCodeByte;
    }
    if (
      slot >= RESIDENT_DIR_SLOTS &&
      r.rawDevicePhone &&
      /^[0-9a-f]{40}$/i.test(r.rawDevicePhone)
    ) {
      Buffer.from(r.rawDevicePhone, 'hex').copy(out, slotOffset1812(slot) + RESIDENT_PHONE_OFF);
    }
  }
  return out;
}

function dirCodeAnomalyProblems(data: Buffer): RoundTripProblem[] {
  const { anomalies } = residentRows1812(data);
  if (!anomalies.length) return [];
  return [
    {
      file: DATA1812_FILE,
      bytes: anomalies.length,
      offsets: anomalies.map((anomaly) =>
        (slotOffset1812(anomaly.slotIndex) + RESIDENT_DIR_CODE_OFF).toString(16).padStart(4, '0'),
      ),
      error: anomalies.map((anomaly) => anomaly.text).join('; '),
    },
  ];
}

function checkRoundTripAdapter1812(
  files: BoardFiles,
  _mode: AreaCodeMode | null,
  opts?: FamilyBuildOptions,
): FamilyRoundTripResult {
  const data = requireData1812(files);
  const anomalies = dirCodeAnomalyProblems(data);
  if (anomalies.length) return { ok: false, problems: anomalies, carried: [] };
  const state = decodeWorking1812(files);
  const masterCode = opts?.masterCode ?? decodeMasterCode1812(data);
  const { secrets, ffPassword, ffDslPassword } = extractCheckSecrets(data);
  try {
    const result = checkRoundTrip1812(data, (scrambled) => {
      const built = buildData1812(scrambled, state, {
        ...opts,
        masterCode,
        secrets: { ...secrets, ...opts?.secrets },
      });
      if (ffPassword && !opts?.secrets?.password)
        built.fill(DATA1812_FILL_BYTE, PASSWORD_OFFSET, PASSWORD_OFFSET + PASSWORD_SIZE);
      if (ffDslPassword && !opts?.secrets?.dslPassword)
        built.fill(
          DATA1812_FILL_BYTE,
          DSL_PASSWORD_OFFSET,
          DSL_PASSWORD_OFFSET + DSL_PASSWORD_SIZE,
        );
      return built;
    });
    return {
      ok: result.ok,
      problems: result.ok
        ? []
        : [{ file: DATA1812_FILE, bytes: result.bytes, offsets: result.offsets }],
      carried: [],
    };
  } catch (err) {
    return {
      ok: false,
      problems: [{ file: DATA1812_FILE, bytes: 0, offsets: [], error: (err as Error).message }],
      carried: [],
    };
  }
}

function checkRebuildAdapter1812(
  files: BoardFiles,
  _mode: AreaCodeMode | null,
  opts?: FamilyBuildOptions,
): FamilyRebuildResult {
  const data = requireData1812(files);
  const anomalies = dirCodeAnomalyProblems(data);
  if (anomalies.length) return { ok: false, problems: anomalies };
  const state = decodeWorking1812(files);
  const masterCode = opts?.masterCode ?? decodeMasterCode1812(data);
  const { secrets } = extractCheckSecrets(data);
  try {
    const result = checkRebuild1812(data, (blank) =>
      buildData1812(blank, state, {
        ...opts,
        masterCode,
        secrets: { ...secrets, ...opts?.secrets },
      }),
    );
    return {
      ok: result.ok,
      problems: result.ok
        ? []
        : [{ file: DATA1812_FILE, bytes: result.bytes, offsets: result.offsets }],
    };
  } catch (err) {
    return {
      ok: false,
      problems: [{ file: DATA1812_FILE, bytes: 0, offsets: [], error: (err as Error).message }],
    };
  }
}

function fileDifferences1812(a: BoardFiles, b: BoardFiles): RoundTripProblem[] {
  const result = diffBuffers1812(requireData1812(a), requireData1812(b));
  return result.ok ? [] : [{ file: DATA1812_FILE, bytes: result.bytes, offsets: result.offsets }];
}

interface ComparableRow1812 {
  directoryCode: string;
  type: ResidentRow['type'];
  name: string;
  phone: string;
  devType: string;
  deviceNumber: string;
  entryCode: string;
  timeZones: string;
  relayMode: string;
}

function comparableRow(row: ResidentRow): ComparableRow1812 {
  return {
    directoryCode: row.directoryCode,
    type: row.type,
    name: row.name,
    phone: row.phone,
    devType: row.devType ?? '',
    deviceNumber: row.deviceNumber ?? '',
    entryCode: row.entryCode,
    timeZones: (row.timeZones ?? []).join(','),
    relayMode: row.relayMode ?? '',
  };
}

function series1812ChangeDetails(
  before: BoardFiles,
  _beforeMode: AreaCodeMode | null,
  after: BoardFiles,
  _afterMode: AreaCodeMode | null,
  { allRows = false } = {},
): SendChange[] {
  const beforeData = requireData1812(before);
  const afterData = requireData1812(after);
  const decoded = <T>(what: string, decode: () => T[]): T[] => {
    try {
      return decode();
    } catch (err) {
      logger('history').error`Change details: ${what} not decoded: ${(err as Error).message}`;
      return [];
    }
  };
  const rows = (buf: Buffer) =>
    decoded('residents', () => residentRows1812(buf).rows.map(comparableRow));
  const label = (row: ComparableRow1812) =>
    `${row.type} ${row.directoryCode}${row.name ? ` (${row.name})` : ''}`;
  const out: SendChange[] = diffRecords(
    rows(beforeData),
    rows(afterData),
    'directoryCode',
    Object.keys(RESIDENT_1812_FIELD_LABELS),
    label,
  ).map((change) => ({
    ...change,
    fields: change.fields.map((field) => ({
      ...field,
      fieldKey: field.field,
      field: RESIDENT_1812_FIELD_LABELS[field.field] ?? field.field,
    })),
  }));

  if (!beforeData.equals(afterData)) {
    const settings = (buf: Buffer) =>
      decoded('gate settings', () =>
        decodeSettings1812({ [DATA1812_FILE]: buf }).filter((setting) => !setting.secret),
      );
    const changed = diffRecords(
      settings(beforeData),
      settings(afterData),
      'key',
      ['value'],
      (setting) => setting,
    );
    for (const change of changed) {
      const setting = change.label;
      out.push({
        key: change.key,
        label: `${GATE_SETTING_CHANGE_LABEL}${setting.group}`,
        change: 'changed',
        fields: change.fields.map((field) => ({
          field: setting.name,
          from: field.from,
          to: field.to,
          fieldKey: setting.key,
          secret: false,
        })),
      });
    }
    for (const secret of SECRET_SLICES_1812) {
      const beforeSlice = beforeData.subarray(secret.offset, secret.offset + secret.size);
      const afterSlice = afterData.subarray(secret.offset, secret.offset + secret.size);
      if (beforeSlice.equals(afterSlice)) continue;
      const beforeSet =
        !allBytesEqual(
          beforeData,
          secret.offset,
          secret.offset + secret.size,
          DATA1812_FILL_BYTE,
        ) && beforeSlice.some((byte) => byte !== 0);
      const afterSet =
        !allBytesEqual(afterData, secret.offset, secret.offset + secret.size, DATA1812_FILL_BYTE) &&
        afterSlice.some((byte) => byte !== 0);
      out.push({
        key: secret.key,
        label: `${GATE_SETTING_CHANGE_LABEL}${secret.group}`,
        change: 'changed',
        fields: [
          {
            field: secret.name,
            from: beforeSet ? '••••' : '',
            to: afterSet ? '••••' : '',
            fieldKey: secret.key,
            secret: true,
          },
        ],
      });
    }
  }

  if (!out.length && !beforeData.equals(afterData)) {
    const patch = diffBuffers(beforeData, afterData);
    const bytes = patch.whole
      ? 'layout changed'
      : `${patch.runs.reduce((total, run) => total + run[1].length / 2, 0)} bytes changed`;
    out.push({
      key: 'data1812',
      label: DATA1812_FILE,
      change: 'changed',
      fields: [{ field: 'Other data', from: '', to: bytes }],
    });
  }

  if (!allRows && out.length > MAX_CHANGE_DETAILS) {
    const more = out.length - MAX_CHANGE_DETAILS;
    out.length = MAX_CHANGE_DETAILS;
    out.push({ key: 'more', label: `…and ${more} more`, change: 'changed', fields: [] });
  }
  return out;
}

export const series1812Adapter: GateFamilyAdapter = {
  family: 'series1812',
  layout: '1812-flat',
  firmwareRange: null,
  models: [],
  familyRules: [],
  cacheFiles: SERIES1812_CACHE_FILES,
  blockSize: DATA1812_BLOCK_SIZE,
  imageSizeBytes: SERIES1812_IMAGE_SIZE,

  sizeOk(name: string, base: Buffer, data: Buffer): boolean {
    return (
      name === DATA1812_FILE &&
      base.length === SERIES1812_IMAGE_SIZE &&
      data.length === SERIES1812_IMAGE_SIZE
    );
  },

  settings: {
    editableKeys: EDITABLE_KEYS_1812,
    decodeSettings(files: BoardFiles, boardInfo?: BoardInfo | null) {
      return decodeSettings1812(files, boardInfo);
    },
    applySettingEdits(
      files: BoardFiles,
      changes: Record<string, unknown> | null | undefined,
      boardInfo?: BoardInfo | null,
    ) {
      return applySettings1812(files, changes, boardInfo, { skipToneCheck: true });
    },
    validateToneEdits(files, changedKeys) {
      validateRelayToneEdits1812(files, changedKeys);
    },
    settingMetadataByKey(key: string) {
      return settingMetadataByKey1812(key);
    },
  },

  directory: {
    maxEntryCodeLength: SERIES1812_MAX_ENTRY_CODE_LENGTH,
    entryCodeDigits: SERIES1812_ENTRY_CODE_DIGITS,
    parseDirectory(files: BoardFiles) {
      return { rows: residentRows1812(requireData1812(files)).rows, unassignedCards: [] };
    },
    decodeWorking(files: BoardFiles): WorkingState {
      return decodeWorking1812(files);
    },
    buildFiles(
      base: BoardFiles,
      _baseMode: AreaCodeMode | null,
      state: WorkingState,
      opts?: FamilyBuildOptions,
    ): BoardFiles {
      return { [DATA1812_FILE]: buildData1812(requireData1812(base), state, opts) };
    },
    extractWorkingSecrets: extractWorkingSecrets1812,
    withPointer(_base, _baseMode, built) {
      return built;
    },
    checkRoundTrip: checkRoundTripAdapter1812,
    checkRebuild: checkRebuildAdapter1812,
    fileDifferences: fileDifferences1812,
    changeDetails: series1812ChangeDetails,
    unpackLocalSyncImage(image: Buffer): BoardFiles {
      if (image.length !== SERIES1812_IMAGE_SIZE) {
        throw new Error(
          `1812 board image must be ${SERIES1812_IMAGE_SIZE} bytes (got ${image.length})`,
        );
      }
      return { [DATA1812_FILE]: Buffer.from(image) };
    },
    packLocalSyncImage(files: BoardFiles): Buffer {
      const data = files[DATA1812_FILE];
      if (!Buffer.isBuffer(data) || data.length !== SERIES1812_IMAGE_SIZE) {
        throw new Error(
          `1812 board image needs a ${SERIES1812_IMAGE_SIZE}-byte ${DATA1812_FILE} (got ${data?.length ?? 'none'})`,
        );
      }
      return Buffer.from(data);
    },
    summaryCounts(files: BoardFiles) {
      return residentCounts1812(requireData1812(files));
    },
    phoneFields(raw: string) {
      const phone = String(raw ?? '')
        .trim()
        .slice(0, 20);
      return phone ? { phone, areaCode: '' } : null;
    },
    generateEntryCode(taken: Iterable<string>) {
      return generateSafeEntryCode(taken, SERIES1812_ENTRY_CODE_DIGITS);
    },
    needsWorkingDirDigits: false,
    portalEligibility: {
      hasDeviceOnlySlots: true,
      isBindableKey: isPortalBindableKey1812,
      isRowEligible: portalEligible1812,
    },
    validatePortalPhonePayload: validatePortalPhonePayload1812,
    deviceSlotHolds: deviceSlotHolds1812,
    grantAccessDigit(files?: BoardFiles) {
      const data = files?.[DATA1812_FILE];
      const offset = RELAYS_OFFSET + RELAY_MOMENTARY_OFF;
      if (!Buffer.isBuffer(data) || data.length <= offset) return '9';
      const tone = data[offset];
      return tone !== undefined && tone <= 9 ? String(tone) : '9';
    },
    findDuplicates(files) {
      const data = files[DATA1812_FILE];
      return Buffer.isBuffer(data) ? findDuplicates1812(data) : [];
    },
    editorSnapshot(files) {
      const data = requireData1812(files);
      const { rows } = residentRows1812(data);
      return {
        rows,
        unassignedCards: [],
        areaCodes: [],
        emptyCodes: emptySlots1812(data),
        dirDigits: 2,
        duplicates: findDuplicates1812(data),
        grantAccessDigit: this.grantAccessDigit(files),
      };
    },
    canonicalCode(raw, opts) {
      if (opts?.strict === false) {
        try {
          return slotKey1812(parseSlotKey1812(raw));
        } catch {
          return null;
        }
      }
      return slotKey1812(parseSlotKey1812(raw));
    },
    matchResidentRow(files, _mode, rawCode) {
      const rows = residentRows1812(requireData1812(files)).rows;
      const row = rows.find((candidate) => noteKey(candidate.directoryCode) === noteKey(rawCode));
      return { code: row?.directoryCode || rawCode, row };
    },
    validateCreateBody(body) {
      const email = body.email !== undefined ? checkEmail(body.email) : '';
      const explicitSlot = parseExplicitSlot1812(body);
      const targetDeviceOnly =
        explicitSlot !== null ? explicitSlot >= RESIDENT_DIR_SLOTS : body.deviceOnly === true;
      const slotPreview =
        explicitSlot !== null
          ? slotKey1812(explicitSlot)
          : previewSlotText1812(body.directoryCode ?? body.slotIndex);
      if (targetDeviceOnly && (email !== '' || body.portalEnabled === true)) {
        return {
          previewSummary: `Added entry ${slotPreview}`.trim(),
          error: 'Device-only slots cannot be linked to a Resident Portal account.',
        };
      }
      return { previewSummary: `Added entry ${slotPreview}`.trim() };
    },
    createResident(files, _mode, body) {
      const buf = requireData1812(files);
      const { email: _email, portalEnabled: _portal, type: _type, ...fields } = body;
      const next = addEntry1812(buf, fields);
      let createdSlot = -1;
      let createdCode = '';
      for (let slot = 0; slot < RESIDENT_SLOT_COUNT; slot++) {
        if (isSlotEmpty1812(buf, slot) && !isSlotEmpty1812(next, slot)) {
          createdSlot = slot;
          createdCode = slotKey1812(slot);
          break;
        }
      }
      const summary = createdCode
        ? `Added ${createdSlot >= RESIDENT_DIR_SLOTS ? 'device' : 'resident'} ${createdCode}`
        : 'Added entry';
      return {
        files: { [DATA1812_FILE]: next },
        mode: null,
        createdCode,
        portalEligible:
          Boolean(createdCode) && createdSlot >= 0 && createdSlot < RESIDENT_DIR_SLOTS,
        summary,
        profileFields: {},
      };
    },
    validateUpdateBody() {},
    updateResident(files, _mode, code, fields) {
      const next = applyResidentEdit1812(requireData1812(files), {
        ...(fields as ResidentEdit1812),
        slotIndex: undefined,
        directoryCode: code,
      });
      return { files: { [DATA1812_FILE]: next }, mode: null };
    },
    deleteResident(files, _mode, code) {
      return {
        files: { [DATA1812_FILE]: deleteResident1812(requireData1812(files), code) },
        mode: null,
      };
    },
    removeDirectoryCode(files, mode, code) {
      return this.deleteResident(files, mode, code);
    },
    bulkResidents(files, _mode, action, rawCodes) {
      if (action !== 'delete' && action !== 'removeCode') {
        throw httpError('Security levels are not supported on Series 1812.', 409);
      }
      const codes = [
        ...new Set(
          rawCodes.map((c) =>
            slotKey1812(
              parseSlotKey1812(
                typeof c === 'number' ? c : scalarInputText1812(c, 'Directory code').trim(),
              ),
            ),
          ),
        ),
      ];
      const next = codes.reduce(
        (cur, code) => deleteResident1812(cur, code),
        requireData1812(files),
      );
      const summary =
        action === 'delete'
          ? `Bulk deleted ${codes.length} entries`
          : `Bulk removed ${codes.length} directory codes`;
      return { files: { [DATA1812_FILE]: next }, mode: null, codes, summary };
    },
    importResidents(files, _mode, rawRows) {
      let simulated: Buffer = Buffer.from(requireData1812(files));
      let added = 0;
      let updated = 0;
      const errors: { row: number; directoryCode: string; error: string }[] = [];
      const notesToSave: [string, string][] = [];

      const pickImportSlot = (item: ResidentEdit1812): number => {
        const explicitSlot = parseExplicitSlot1812(item);
        if (explicitSlot !== null) return explicitSlot;
        const wantDeviceOnly = item.deviceOnly === true;
        const start = wantDeviceOnly ? RESIDENT_DIR_SLOTS : 0;
        const end = wantDeviceOnly ? RESIDENT_SLOT_COUNT : RESIDENT_DIR_SLOTS;
        for (let i = start; i < end; i++) {
          if (isSlotEmpty1812(simulated, i)) return i;
        }
        throw httpError(
          wantDeviceOnly
            ? `All ${RESIDENT_SLOT_COUNT - RESIDENT_DIR_SLOTS} device-only slots are full. Remove one first.`
            : `All ${RESIDENT_DIR_SLOTS} resident slots are full. Remove one first.`,
          409,
        );
      };

      for (const [index, raw] of rawRows.entries()) {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
          errors.push({
            row: index + 1,
            directoryCode: '',
            error: 'Import row must be an object.',
          });
          continue;
        }
        const item = raw as ResidentEdit1812 & { note?: unknown };
        const { note, ...fields } = item;
        let code = previewSlotText1812(item.directoryCode ?? item.slotIndex);
        try {
          const slot = pickImportSlot(item);
          code = slotKey1812(slot);
          const isNew = isSlotEmpty1812(simulated, slot);
          simulated = isNew
            ? addEntry1812(simulated, { ...fields, slotIndex: slot })
            : applyResidentEdit1812(simulated, { ...fields, slotIndex: slot });
          if (isNew) added++;
          else updated++;
          if (typeof note === 'string' && note.trim()) notesToSave.push([code, note]);
        } catch (err) {
          errors.push({ row: index + 1, directoryCode: code, error: (err as Error).message });
        }
      }
      return {
        files: { [DATA1812_FILE]: simulated },
        mode: null,
        added,
        updated,
        errors,
        notesToSave,
      };
    },
  },

  transactions: {
    recordSize: RCV_1812_RECORD_SIZE,
    parseRaw: parseRcv1812Raw,
    orderPull: orderRcvOut1812,
    decodeEvent: decodeRcv1812Event,
    decodeRelayNumbers: decodeRcv1812RelayNumbers,
    hasValidDate: hasValidDate1812,
    recordTime: recordTime1812,
    formatTime: formatTime1812,
    hour24: hour241812,
    dedupKey: dedupKey1812,
    minuteRawPrefix: minuteRawPrefix1812,
    hiddenRawPatterns: [],
    localSyncFileName: 'RCV_OUT.BIN',
    localSyncImageSize: RCV_1812_FILE_SIZE,
    validateLocalSyncBuffer(buf) {
      if (buf.length < RCV_1812_HEADER_SIZE) {
        throw httpError('rcvOutB64 must include a valid 1812 ring-buffer header', 400);
      }
      const status = buf[0];
      const head = buf.readUInt16LE(1);
      const tail = buf.readUInt16LE(3);
      if (status !== 0xff && (head > RCV_1812_RING_RECORDS || tail > RCV_1812_RING_RECORDS)) {
        throw httpError('rcvOutB64 must start with a valid 1812 ring-buffer header', 400);
      }
    },
    buildTxMarker: buildTxMarker1812,
  },

  relays: {
    maxRelays: SERIES1812_MAX_RELAYS,
    builtInRelays: SERIES1812_BUILT_IN_RELAYS,
    labelsNeedWorkingFiles: true,
    openableNeedsBaseFile: DATA1812_FILE,
    parseStatus(raw: string) {
      return parseRelayStatus1812(raw, SERIES1812_MAX_RELAYS);
    },
    relayLabels(working: BoardFiles | null): Record<string, string> {
      const data = working?.[DATA1812_FILE];
      if (!Buffer.isBuffer(data) || data.length !== DATA1812_SIZE) return {};
      const out: Record<string, string> = {};
      for (let i = 0; i < RELAY_COUNT; i++) {
        const name = readAscii1812(data, RELAYS_OFFSET + i * RELAY_STRIDE, RELAY_NAME_SIZE).trim();
        if (name) out[String(i)] = name;
      }
      return out;
    },
    openableRelays(base, _prefs, caps): number[] {
      return Array.from(
        { length: maxRelaysFromData1812(base?.[DATA1812_FILE]) },
        (_, i) => i,
      ).filter((relay) => (relay !== 0 || caps.supportsRelay0) && relay < caps.maxRelays);
    },
    commandRelays(): number[] {
      return [];
    },
  },

  transports: {
    createTransport(gate, deps) {
      return createSeries1812Transport({ ...gate, systemFamily: 'series1812' }, deps);
    },
    defaultSendVerifyIgnore() {
      return series1812VerifyIgnore();
    },
    localSyncVerifyIgnore() {
      return series1812VerifyIgnore();
    },
  },
};
