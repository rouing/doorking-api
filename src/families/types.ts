/**
 * @module src/families/types
 *
 * Decomposed 5-part `GateFamilyAdapter` contract separating DoorKing hardware-family logic
 * (`series30` = 1833/1834/1835/1837/1838 vs `series1812` = 1812 Access Plus) behind clean,
 * focused codecs so `gate-cache`, `pull-archive`, `tx-history`, `tx-audit`, `web/editing`, and
 * `web/jobs` dispatch uniformly without scattering `if (systemFamily === ...)` branches.
 */
import type { RecordChange } from '../audit.ts';
import type { BoardModelProfile, ProfileRule } from '../board-profiles.ts';
import type { RcvEvent, RcvRecord, RelayLabels } from '../board-files.ts';
import type { GateSetting } from '../gate-settings.ts';
import type { RoundTripProblem, WorkingState } from '../gate-state.ts';
import type { parseRelayStatus } from '../gate-pull.ts';
import type { areaCodeUsage, BoardBuffers, EditOptions } from '../residents-edit.ts';
import type { GateTransport, TransportDeps, TransportGate } from '../transports/index.ts';
import type {
  AreaCodeMode,
  BoardFiles,
  BoardInfo,
  GateCapabilities,
  GatePrefs,
  ResidentRow,
  SystemFamily,
} from '../types.ts';

export type RelayStatus = ReturnType<typeof parseRelayStatus>[number];

export interface FamilyBuildOptions {
  areaCodeSlots?: number;
  masterCode?: string;
  /** Encrypted working-copy secret overlay (from `gate_working_secrets`) applied during build. */
  secrets?: Record<string, string> | null;
}

export interface FamilyRoundTripResult {
  ok: boolean;
  problems: RoundTripProblem[];
  carried: string[];
}

export interface FamilyRebuildResult {
  ok: boolean;
  problems: RoundTripProblem[];
}

export interface FamilyApplySettingsResult {
  files: BoardFiles;
  changed: { key: string; name: string; from: string; to: string }[];
  bytes: { offset: number; from: number; to: number }[];
  map: Buffer;
}

export interface DirectoryDuplicate {
  kind: string;
  value: string;
  holders: string[];
  text: string;
}

export interface DirectoryEditorSnapshot {
  rows: ResidentRow[];
  unassignedCards: string[];
  areaCodes: ReturnType<typeof areaCodeUsage>;
  emptyCodes: string[];
  dirDigits: number;
  duplicates: DirectoryDuplicate[];
  grantAccessDigit: string;
}

export type DirectoryBulkAction = 'setSecurityLevel' | 'delete' | 'removeCode';

export interface DirectoryCreateResult {
  files: BoardFiles;
  mode: AreaCodeMode | null;
  createdCode: string;
  portalEligible: boolean;
  summary: string;
  profileFields: Record<string, unknown>;
}

export interface DirectoryBulkResult {
  files: BoardFiles;
  mode: AreaCodeMode | null;
  codes: string[];
  summary: string;
  profileFields?: Record<string, unknown>;
}

export interface DirectoryImportResult {
  files: BoardFiles;
  mode: AreaCodeMode | null;
  added: number;
  updated: number;
  errors: { row: number; directoryCode: string; error: string }[];
  notesToSave: [string, string][];
}

/** 1. Board settings codec (decode fields, apply edits, validate relay tones, look up field metadata). */
export interface FamilySettingsCodec {
  /** Editable, non-secret setting keys tracked in working-copy diff and rebase state. */
  readonly editableKeys: ReadonlySet<string>;
  decodeSettings(files: BoardFiles, boardInfo?: BoardInfo | null): GateSetting[];
  applySettingEdits(
    files: BoardFiles,
    changes: Record<string, unknown> | null | undefined,
    boardInfo?: BoardInfo | null,
  ): FamilyApplySettingsResult;
  /** Throws HTTP 409 when any actually-changed key introduces a duplicate relay-tone digit on active relays. */
  validateToneEdits(
    files: BoardFiles,
    changedKeys: Iterable<string>,
    opts?: { commandRelays?: number[]; boardInfo?: BoardInfo | null },
  ): void;
  settingMetadataByKey(key: string): { grp: string; name: string } | undefined;
}

/**
 * 2. Directory, working-copy serialization, round-trip/rebuild verification, and summary counts.
 * Every image comes with its area-code mode (`null`: not recorded, the reader detects it); a family without
 * area-code modes ignores it. A built image is in `state.areaCodeMode`.
 */
export interface FamilyDirectoryCodec {
  /** Maximum digits accepted when parsing/printing an entry code (`4` for Series-30, `8` for Series-1812). */
  readonly maxEntryCodeLength: number;
  /** Standard digit length used when generating a new entry code (`4` for Series-30, `5` for Series-1812). */
  readonly entryCodeDigits: number;
  parseDirectory(
    files: BoardFiles,
    mode: AreaCodeMode | null,
  ): { rows: ResidentRow[]; unassignedCards: string[] };
  decodeWorking(files: BoardFiles, mode: AreaCodeMode | null): WorkingState;
  buildFiles(
    base: BoardFiles,
    baseMode: AreaCodeMode | null,
    state: WorkingState,
    opts?: FamilyBuildOptions,
  ): BoardFiles;
  /** Extracts secret-only edits between `base` and `want` for families that store secrets outside `gate_settings`. */
  extractWorkingSecrets?(base: BoardFiles, want: BoardFiles): Record<string, string> | null;
  withPointer(
    base: BoardFiles,
    baseMode: AreaCodeMode | null,
    built: BoardFiles,
    builtMode: AreaCodeMode | null,
  ): BoardFiles;
  checkRoundTrip(
    files: BoardFiles,
    mode: AreaCodeMode | null,
    opts?: FamilyBuildOptions,
  ): FamilyRoundTripResult;
  checkRebuild(
    files: BoardFiles,
    mode: AreaCodeMode | null,
    opts?: FamilyBuildOptions,
  ): FamilyRebuildResult;
  fileDifferences(a: BoardFiles, b: BoardFiles): RoundTripProblem[];
  /** What changed, for History and the send preview; cut at 200 rows unless `opts.allRows`. */
  changeDetails(
    before: BoardFiles,
    beforeMode: AreaCodeMode | null,
    after: BoardFiles,
    afterMode: AreaCodeMode | null,
    opts?: { allRows?: boolean },
  ): RecordChange[];
  unpackLocalSyncImage(image: Buffer): BoardFiles;
  packLocalSyncImage(files: BoardFiles): Buffer;
  summaryCounts(
    files: BoardFiles,
    mode: AreaCodeMode | null,
  ): { residentsCount: number; cardsCount: number };
  /** Series-30 DKS Cloud SOAP `{residents,vendors}` UserID tag counts (omitted on families without SOAP counts). */
  soapResidentCounts?(files: BoardFiles, mode: AreaCodeMode | null): [number, number];
  /** The area-code mode the files state by themselves, or `null` (omitted on families without area-code modes). */
  modeEvidence?(files: BoardFiles): AreaCodeMode | null;
  phoneFields(
    raw: string,
    existing?: { phone?: string; areaCode?: string; keepLeadingOne?: boolean },
  ): { phone: string; areaCode: string } | null;
  generateEntryCode(taken: Iterable<string>, files?: BoardFiles): string;
  /** Whether canonicalizing a route `:code` requires reading the gate's configured directory-code digit count. */
  readonly needsWorkingDirDigits: boolean;
  /** Portal-eligibility rules (`hasDeviceOnlySlots`, pre-SQL key check, and post-SQL row check). */
  readonly portalEligibility: {
    readonly hasDeviceOnlySlots: boolean;
    isBindableKey(rawCode: string, codeKey: string): boolean;
    isRowEligible(row: Pick<ResidentRow, 'type' | 'deviceOnly' | 'slotIndex'>): boolean;
  };
  /** Validates and normalizes a Resident Portal `kind: 'phone'` change-request payload for this family. */
  validatePortalPhonePayload(unit: ResidentRow, rawPayload: unknown): unknown;
  deviceSlotHolds(row: Pick<ResidentRow, 'type' | 'deviceOnly' | 'devType'>): boolean;
  grantAccessDigit(files?: BoardFiles): string;
  /** Finds duplicate directory codes, entry codes, or credentials that block sending. */
  findDuplicates(files: BoardFiles, mode: AreaCodeMode | null): DirectoryDuplicate[];
  /** Decodes the resident editor snapshot (`rows`, `areaCodes`, `emptyCodes`, `dirDigits`, `duplicates`, `grantAccessDigit`). */
  editorSnapshot(files: BoardFiles, mode: AreaCodeMode | null): DirectoryEditorSnapshot;
  /** Normalizes a route `:code` parameter (`strict: false` returns `null` on invalid format instead of throwing). */
  canonicalCode(raw: string, opts?: { dirDigits?: number | null; strict?: boolean }): string | null;
  /** Finds a resident row and canonical code in decoded working files for `PUT /residents/:code`. */
  matchResidentRow(
    files: BoardFiles,
    mode: AreaCodeMode | null,
    rawCode: string,
  ): { code: string; row: ResidentRow | undefined };
  /** Pre-validates a `POST /residents` request body before opening `withHistory` (portal/email checks). */
  validateCreateBody(body: Record<string, unknown>): { previewSummary: string; error?: string };
  /** Creates a resident/vendor/device entry on working files and returns the resolved code, portal eligibility, and summary. */
  createResident(
    files: BoardFiles,
    mode: AreaCodeMode | null,
    body: Record<string, unknown>,
    opts: EditOptions,
  ): DirectoryCreateResult;
  /** Validates `PUT /residents/:code` body fields before applying the edit. */
  validateUpdateBody(body: Record<string, unknown>): void;
  /** Applies an edit to an existing entry in working files. */
  updateResident(
    files: BoardFiles,
    mode: AreaCodeMode | null,
    code: string,
    fields: Record<string, unknown>,
    opts: EditOptions,
  ): { files: BoardFiles; mode: AreaCodeMode | null };
  /** Clears an entry's data while keeping its directory slot (on 1812, clears the fixed slot). */
  deleteResident(
    files: BoardFiles,
    mode: AreaCodeMode | null,
    code: string,
  ): { files: BoardFiles; mode: AreaCodeMode | null };
  /** Removes a directory code from the board (on 1812, clears the fixed slot). */
  removeDirectoryCode(
    files: BoardFiles,
    mode: AreaCodeMode | null,
    code: string,
  ): { files: BoardFiles; mode: AreaCodeMode | null };
  /** Executes a bulk resident action (`setSecurityLevel`, `delete`, or `removeCode`) across `rawCodes`. */
  bulkResidents(
    files: BoardFiles,
    mode: AreaCodeMode | null,
    action: DirectoryBulkAction,
    rawCodes: unknown[],
    opts: { securityLevel?: number; editOpts: EditOptions },
  ): DirectoryBulkResult;
  /** Simulates a bulk CSV/JSON resident import, collecting per-row errors and notes without mutating `files`. */
  importResidents(
    files: BoardFiles,
    mode: AreaCodeMode | null,
    rawRows: unknown[],
    opts: {
      editOpts: EditOptions;
      checkProfileRefusal?: (
        before: BoardBuffers,
        after: BoardBuffers,
        fields: Record<string, unknown>,
      ) => string | null;
    },
  ): DirectoryImportResult;
}

/** 3. Transaction ring-buffer & event decoding codec (`10`-byte Series-30 vs `13`-byte 1812 records; no on-board year). */
export interface FamilyTransactionCodec {
  readonly recordSize: number;
  parseRaw(rawHex: string, year?: number): RcvRecord;
  orderPull(buf: Buffer, pulledAt?: Date): RcvRecord[];
  decodeEvent(
    transaction: { raw: string; eventFlags?: number },
    relayLabels?: RelayLabels,
  ): RcvEvent;
  decodeRelayNumbers(transaction: { raw: string }): number[];
  hasValidDate(record: RcvRecord): boolean;
  recordTime(record: RcvRecord): number;
  formatTime(record: Pick<RcvRecord, 'hour' | 'minute' | 'pm'>): string;
  hour24(record: Pick<RcvRecord, 'hour' | 'pm'>): number | null;
  dedupKey(raw: string): string;
  /** SQL `LIKE` prefix (without trailing `%`) matching `tx_history.raw` for the given minute, or `null` if unindexed. */
  minuteRawPrefix(minute: {
    month: number;
    day: number;
    hour: number;
    minute: number;
  }): string | null;
  /**
   * SQL `LIKE` patterns matching the `tx_history.raw` of records that are kept in the history (so a pull still lines
   * up with the saved tail) but never listed, counted or alerted on.
   */
  readonly hiddenRawPatterns: readonly string[];
  /** Transaction filename logged during local Web Serial pulls (`'rcv_out.bin'` vs `'RCV_OUT.BIN'`). */
  readonly localSyncFileName: string;
  /** Expected raw transaction image size in bytes for local Web Serial pulls. */
  readonly localSyncImageSize: number;
  /** Throws HTTP 400 when a local Web Serial transaction buffer lacks a valid ring header/trailer. */
  validateLocalSyncBuffer(buf: Buffer): void;
  buildTxMarker(buf: Buffer, prevMarker?: string | null): string | null;
}

/** 4. Live relay status/command codec (`0..18` Series-30 vs `0..7` 1812). */
export interface FamilyRelayCodec {
  readonly maxRelays: number;
  readonly builtInRelays: number;
  /** Whether effective relay labels are decoded from board working files rather than `prefs.relayLabels`. */
  readonly labelsNeedWorkingFiles: boolean;
  /** Base filename required to compute `openableRelays`, or `null` when only `prefs` and `caps` are needed. */
  readonly openableNeedsBaseFile: string | null;
  parseStatus(raw: string): RelayStatus[];
  relayLabels(working: BoardFiles | null, prefs?: GatePrefs | null): Record<string, string>;
  /** The relays a command may open; relay 0 and every relay at or above `caps.maxRelays` are left out when `caps` does not offer them. */
  openableRelays(
    base: BoardFiles | null,
    prefs: GatePrefs | null | undefined,
    caps: Pick<GateCapabilities, 'supportsRelay0' | 'maxRelays'>,
  ): number[];
  commandRelays(prefs?: GatePrefs | null): number[];
}

/** 5. Transport factory (DKS Cloud SOAP / Direct TCP / Direct RS-232 / Local Web Serial). */
export interface FamilyTransportFactory {
  createTransport(gate: TransportGate, deps: TransportDeps): GateTransport;
  /** Default check-pull verify-ignore byte ranges for non-local-sync sends (omitted when transport supplies them). */
  defaultSendVerifyIgnore?(): Record<string, Array<[number, number]>>;
  /** Check-pull verify-ignore byte ranges for local Web Serial sends. */
  localSyncVerifyIgnore(firmware?: number): Record<string, Array<[number, number]>>;
}

/** Complete adapter for one DoorKing hardware family (`series30`, `series4e` or `series1812`). */
export interface GateFamilyAdapter {
  readonly family: SystemFamily;
  /** How the board image is laid out: `names.bin` + `phone.bin` + `cards.bin`, or one flat 1812 image. */
  readonly layout: 'series30-triad' | '1812-flat';
  /** Firmware bytes the family's boards report (inclusive), checked on a direct link; null when not checked. */
  readonly firmwareRange: readonly [number, number] | null;
  /** The board models a gate of this family may be given, each with its profile rules. */
  readonly models: readonly BoardModelProfile[];
  /** Profile rules that apply to every gate of the family, whatever its model. */
  readonly familyRules: readonly ProfileRule[];
  readonly cacheFiles: readonly string[];
  readonly blockSize: number;
  readonly imageSizeBytes: number;
  sizeOk(name: string, base: Buffer, data: Buffer): boolean;
  readonly settings: FamilySettingsCodec;
  readonly directory: FamilyDirectoryCodec;
  readonly transactions: FamilyTransactionCodec;
  readonly relays: FamilyRelayCodec;
  readonly transports: FamilyTransportFactory;
}
