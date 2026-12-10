/**
 * @module src/families/types
 *
 * Decomposed 5-part `GateFamilyAdapter` contract separating DoorKing hardware-family logic
 * (`series30` = 1833/1834/1835/1837/1838 vs `series1812` = 1812 Plus / Access Plus) behind clean,
 * focused codecs so `gate-cache`, `pull-archive`, `tx-history`, `tx-audit`, `web/editing`, and
 * `web/jobs` dispatch uniformly without scattering `if (systemFamily === ...)` branches.
 */
import type { RecordChange } from '../audit.ts';
import type { RcvEvent, RcvRecord, RelayLabels } from '../board-files.ts';
import type { GateSetting } from '../gate-settings.ts';
import type { RoundTripProblem, WorkingState } from '../gate-state.ts';
import type { parseRelayStatus } from '../gate-pull.ts';
import type { GateTransport, TransportDeps, TransportGate } from '../transports/index.ts';
import type { BoardFiles, GatePrefs, ResidentRow, SystemFamily } from '../types.ts';

export type RelayStatus = ReturnType<typeof parseRelayStatus>[number];

export interface FamilyBuildOptions {
  areaCodeSlots?: number;
  masterCode?: string;
  /** Encrypted working-copy secret overlay (e.g. `secrets1812.json`) applied during build. */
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

/** 1. Board settings codec (decode fields, apply edits, look up field metadata for DB persistence). */
export interface FamilySettingsCodec {
  decodeSettings(files: BoardFiles): GateSetting[];
  applySettingEdits(files: BoardFiles, changes: Record<string, unknown> | null | undefined): FamilyApplySettingsResult;
  settingMetadataByKey(key: string): { grp: string; name: string } | undefined;
}

/** 2. Directory, working-copy serialization, round-trip/rebuild verification, and summary counts. */
export interface FamilyDirectoryCodec {
  /** Maximum digits accepted when parsing/printing an entry code (`4` for Series-30, `8` for Series-1812). */
  readonly maxEntryCodeLength: number;
  /** Standard digit length used when generating a new entry code (`4` for Series-30, `5` for Series-1812). */
  readonly entryCodeDigits: number;
  parseDirectory(files: BoardFiles): { rows: ResidentRow[]; unassignedCards: string[] };
  decodeWorking(files: BoardFiles): WorkingState;
  buildFiles(base: BoardFiles, state: WorkingState, opts?: FamilyBuildOptions): BoardFiles;
  /** Extracts secret-only edits between `base` and `want` for families that store secrets outside `gate_settings`. */
  extractWorkingSecrets?(base: BoardFiles, want: BoardFiles): Record<string, string> | null;
  withPointer(base: BoardFiles, built: BoardFiles): BoardFiles;
  checkRoundTrip(files: BoardFiles, opts?: FamilyBuildOptions): FamilyRoundTripResult;
  checkRebuild(files: BoardFiles, opts?: FamilyBuildOptions): FamilyRebuildResult;
  fileDifferences(a: BoardFiles, b: BoardFiles): RoundTripProblem[];
  changeDetails(before: BoardFiles, after: BoardFiles): RecordChange[];
  unpackLocalSyncImage(image: Buffer): BoardFiles;
  packLocalSyncImage(files: BoardFiles): Buffer;
  summaryCounts(files: BoardFiles): { residentsCount: number; cardsCount: number };
  /** Series-30 DKS Cloud SOAP `{residents,vendors}` UserID tag counts (omitted on families without SOAP counts). */
  soapResidentCounts?(files: BoardFiles): [number, number];
  phoneFields(raw: string, existing?: { phone?: string; areaCode?: string; keepLeadingOne?: boolean }): { phone: string; areaCode: string } | null;
  generateEntryCode(taken: Iterable<string>, files?: BoardFiles): string;
  portalEligible(row: Pick<ResidentRow, 'type' | 'deviceOnly' | 'slotIndex'>): boolean;
  deviceSlotHolds(row: Pick<ResidentRow, 'type' | 'deviceOnly' | 'devType'>): boolean;
  grantAccessDigit(files?: BoardFiles): string;
}

/** 3. Transaction ring-buffer & event decoding codec (`10`-byte Series-30 vs `13`-byte 1812 records; no on-board year). */
export interface FamilyTransactionCodec {
  readonly recordSize: number;
  parseRaw(rawHex: string, year?: number): RcvRecord;
  orderPull(buf: Buffer, pulledAt?: Date): RcvRecord[];
  decodeEvent(transaction: { raw: string }, relayLabels?: RelayLabels): RcvEvent;
  decodeRelayNumbers(transaction: { raw: string }): number[];
  hasValidDate(record: RcvRecord): boolean;
  recordTime(record: RcvRecord): number;
  hour24(record: Pick<RcvRecord, 'hour' | 'pm'>): number | null;
  dedupKey(raw: string): string;
  /** SQL `LIKE` prefix (without trailing `%`) matching `tx_history.raw` for the given minute, or `null` if unindexed. */
  minuteRawPrefix(minute: { month: number; day: number; hour: number; minute: number }): string | null;
  buildTxMarker(buf: Buffer, prevMarker?: string | null): string | null;
}

/** 4. Live relay status/command codec (`0..18` Series-30 vs `0..7` 1812). */
export interface FamilyRelayCodec {
  readonly maxRelays: number;
  readonly builtInRelays: number;
  parseStatus(raw: string): RelayStatus[];
  relayLabels(working: BoardFiles | null, prefs?: GatePrefs | null): Record<string, string>;
  openableRelays(base: BoardFiles | null, prefs?: GatePrefs | null): number[];
  commandRelays(prefs?: GatePrefs | null): number[];
}

/** 5. Transport factory (DKS Cloud SOAP / Direct TCP / Direct RS-232 / Local Web Serial). */
export interface FamilyTransportFactory {
  createTransport(gate: TransportGate, deps: TransportDeps): GateTransport;
}

/** Complete adapter for one DoorKing hardware family (`series30` or `series1812`). */
export interface GateFamilyAdapter {
  readonly family: SystemFamily;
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
