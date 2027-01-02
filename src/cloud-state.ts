/**
 * @module src/cloud-state
 *
 * Canonical `CloudState` projection shared across DK Cloud preflight, conflict detection,
 * step planning, post-apply verification, and SOAP round-trip verification (`verifyCloudSend`).
 * Reuses existing Series 30 decoders (`decodeWorking`, `blankAccessByte`,
 * `namesDirDigits`, `namesLayout`) without duplicating binary parsers.
 */

import { namesDirDigits, namesLayout, parseNamesBin } from './board-files.ts';
import type { WorkingState } from './gate-state.ts';
import { blankAccessByte, type BoardBuffers } from './residents-edit.ts';
import type { DaysOfWeek, DirectoryTab, PortalContent, Resident, Vendor } from './cloud-wire.ts';
import type { AreaCodeMode, GatePrefs } from './types.ts';

/** Non-binary Tracker expansion switch state (strictly excludes server-only `prevTime1`/`prevTime2`). */
export interface TrackerIntent {
  enabled: boolean;
  tracker1: boolean;
  tracker2: boolean;
}

/** Injected portal `<select>` visible labels for Series 30 dropdowns. */
export interface PortalVocabulary {
  readonly areaCodes: Readonly<Record<AreaCodeMode, string>>;
  readonly memory: Readonly<Record<string, string | null>>;
  readonly apbMode: Readonly<Record<string, string | null>>;
  readonly apbCounterEvery: Readonly<Record<string, string | null>>;
  /** Portal value used to save a blank security level (`0xFF` on non-MemPLUS), unset until captured. */
  readonly blankSecurityLevel: string | null;
}

/**
 * Default portal `<select>` visible labels, read from the live portal (verified 2026-12-31).
 * A `null` label has not been seen there yet and refuses the sends that need it.
 */
export const PORTAL_LABELS: PortalVocabulary = Object.freeze({
  areaCodes: Object.freeze({
    10: '10 Area Codes',
    255: '255 Area Codes',
  }),
  memory: Object.freeze({
    '25': '25',
    '75': '75',
    '125': '125',
    '250': '250',
    '500': '500',
    '1000': '1000',
    '2000': '2000',
    '3000': '3000',
  }),
  apbMode: Object.freeze({
    Off: 'Off',
    Passive: 'Passive',
    Active: 'Active',
    Trap: 'Trap',
  }),
  apbCounterEvery: Object.freeze({
    Off: 'Off',
    '15 Mins': '15 Mins',
    '30 Mins': '30 Mins',
    Hour: 'Hour',
  }),
  blankSecurityLevel: null,
});

/** Returns `true` when any anti-passback dropdown label in `vocab` has not been captured yet. */
export function hasUnverifiedApbLabels(vocab: PortalVocabulary = PORTAL_LABELS): boolean {
  return (
    Object.values(vocab.apbMode).some((label) => label === null) ||
    Object.values(vocab.apbCounterEvery).some((label) => label === null)
  );
}

/** Resolves a portal system-memory dropdown label to canonical size (e.g. `'3000'`), or `null` when empty/unrecognized. */
export function decodePortalMemoryLabel(
  label: string,
  vocab: PortalVocabulary = PORTAL_LABELS,
): string | null {
  const trimmed = label.trim();
  if (trimmed === '') return null;
  for (const [size, portalLabel] of Object.entries(vocab.memory)) {
    if (portalLabel !== null && portalLabel === trimmed) return size;
  }
  return null;
}

/** Resolves a portal area-code dropdown label to `10 | 255`, or `null` when unrecognized. */
export function decodePortalAreaCodeLabel(
  label: string,
  vocab: PortalVocabulary = PORTAL_LABELS,
): AreaCodeMode | null {
  const trimmed = label.trim();
  if (trimmed === vocab.areaCodes[10]) return 10;
  if (trimmed === vocab.areaCodes[255]) return 255;
  return null;
}

/** Canonical directory entry (Resident or Vendor) with cards preserved as a sorted multiset. */
export interface CloudDirectoryEntry {
  directoryCode: string;
  tab: DirectoryTab;
  name: string;
  hidden: boolean;
  areaCode: string;
  /** Local phone digits only (`"1234567"` or `""`). */
  phone: string;
  entryCode: string;
  /** Normalized numeric string (`""` for no level `0xFF`, `"0"`..`"30"` otherwise; `"00"` never becomes `"1"`). */
  securityLevel: string;
  /** `""` when unset or `"0"`, else `"1"`..`"8"`. */
  elevatorRef: string;
  /** Board integer string (`""` or `"1"`..`"64"`) or verbatim portal text on portal projections. */
  floor: string;
  /** Sorted multiset of normalized 5-digit card numbers (duplicates preserved). */
  cards: string[];
}

/** Raw non-BCD or mass-enable card record retained for fail-closed refusal checks. */
export interface CloudRawCard {
  cardNumber: string;
  rawCode: string;
}

/** Blank or duplicate directory code observed within or across Resident/Vendor tabs. */
export interface CloudDirectoryIssue {
  kind: 'blank_code' | 'duplicate_code';
  directoryCode: string;
  tabs: DirectoryTab[];
}

/** Non-default access-level/elevator values held on an otherwise blank board entry code. */
export interface BlankCodeAccess {
  securityLevel: string;
  elevatorRef: string;
}

/** Canonical cross-surface representation of a Series 30 gate for DK Cloud overlay operations. */
export interface CloudState {
  source: 'board' | 'portal';
  /** Parsed directory code digit count (`1..4`), or `null` when unreadable on a portal projection. */
  dirDigits: number | null;
  areaCodeMode: AreaCodeMode | null;
  /** Non-secret settings keyed by `gate-settings.ts` key in canonical board string representation. */
  settings: Record<string, string>;
  /** Keys present in the source whose canonical value could not be decoded unambiguously. */
  undecodedSettings: string[];
  /** Occupied directory entries keyed by normalized `directoryCode` (blank board entries omitted; blank portal rows retained). */
  entries: Record<string, CloudDirectoryEntry>;
  /** Profile default blank access tuple (`'1'/'1'` on MemPLUS, `''/''` on non-MemPLUS), or `null` when unknown. */
  defaultAccess: BlankCodeAccess | null;
  /** Non-default access fields stored on otherwise blank codes (refused at preview/preflight). */
  blankAccess: Record<string, BlankCodeAccess>;
  /** Blank or duplicate directory codes found during projection. */
  directoryIssues: CloudDirectoryIssue[];
  /** Sorted multiset of unassigned 5-digit card numbers (`0xFFFF` owner in `cards.bin`). */
  unassignedCards: string[];
  /** Sorted multiset of raw non-BCD / mass-enable card records (`0xABxx`, etc.). */
  rawCards: CloudRawCard[];
  /** Undecoded non-blank `names.bin` header bytes (`decodeWorking().extra`). */
  extra: Record<string, string>;
  /** Tracker switches from saved `prefs.tracker` (board) or `SysInfo` + `Relays.aspx` (portal). */
  tracker: TrackerIntent | null;
  /** Portal `SysMsg.aspx` display mode; `null` on board projections. */
  displayMode: 'Single Line' | '8 Line' | null;
}

/** Options for {@link projectPortalToCloudState}. */
export interface ProjectPortalOptions {
  /** Fallback digit width for normalizing directory-code map keys when portal digits are unreadable. */
  dirDigits?: number;
  /** Default security level for truly blank `""` values (`""` / `"0"` = no level `0xFF`, `"1"` = MemPLUS). */
  blankLevel?: string;
  /** Unassigned card numbers on the base board, used to classify a portal `000` placeholder row. */
  baseUnassignedCards?: readonly string[];
  /** Injected portal `<select>` label vocabulary (defaults to {@link PORTAL_LABELS}). */
  vocab?: PortalVocabulary;
  /** Projects portal settings using the single `CLOUD_SETTING_CODECS` table from `cloud-codec.ts`. */
  decodeSettings: (
    portal: PortalContent,
    vocab: PortalVocabulary,
  ) => {
    settings: Record<string, string>;
    undecoded: string[];
  };
}

/** Classification of an all-zero portal directory row representing unassigned board cards. */
export type ZeroRowClassification =
  | { kind: 'none' }
  | {
      kind: 'placeholder';
      tab: DirectoryTab;
      rawCode: string;
      /** Sorted normalized card numbers held by the placeholder row. */
      cards: string[];
    }
  | {
      kind: 'ambiguous';
      tab: DirectoryTab;
      rawCode: string;
    };

/**
 * Classifies an all-zero DK Cloud directory row (`0`, `00`, `000`, `0000`) against
 * the base board's `unassignedCards`.
 *
 * A single all-zero row with blank name, phone, area code, entry code, notes, and floor
 * whose cards are non-empty and all belong to `baseUnassignedCards` — and with no populated
 * zero-code entry on the base or working board — is the portal's disposable placeholder for
 * those ownerless board cards. Any other all-zero row carrying a base unassigned card (or
 * multiple all-zero rows while one does) is `'ambiguous'` and must be repaired in the portal.
 */
export function classifyPortalZeroRow(
  portal: PortalContent,
  baseUnassignedCards: readonly string[],
  boardStates?: {
    baseEntries?: Readonly<Record<string, CloudDirectoryEntry>>;
    workingEntries?: Readonly<Record<string, CloudDirectoryEntry>>;
  },
): ZeroRowClassification {
  const zeroRows: Array<{ tab: DirectoryTab; row: Resident | Vendor }> = [];
  for (const row of portal.residents) {
    if (/^0+$/.test(row.directoryCode.trim())) {
      zeroRows.push({ tab: 'resident', row });
    }
  }
  for (const row of portal.vendors) {
    if (/^0+$/.test(row.directoryCode.trim())) {
      zeroRows.push({ tab: 'vendor', row });
    }
  }
  if (zeroRows.length === 0) return { kind: 'none' };

  const baseSet = new Set(baseUnassignedCards.map((c) => normalizeCardNumber(c)));
  if (baseSet.size === 0) return { kind: 'none' };

  const holdsBaseUnassigned = zeroRows.some(({ row }) =>
    row.cards.some((c) => baseSet.has(normalizeCardNumber(c.device))),
  );
  if (!holdsBaseUnassigned) return { kind: 'none' };

  const first = zeroRows[0];
  if (!first) return { kind: 'none' };
  if (zeroRows.length > 1) {
    return { kind: 'ambiguous', tab: first.tab, rawCode: first.row.directoryCode };
  }

  const hasBoardZeroEntry = (entries?: Readonly<Record<string, CloudDirectoryEntry>>): boolean => {
    if (!entries) return false;
    for (const [code, entry] of Object.entries(entries)) {
      if (/^0+$/.test(code.trim()) && !isBlankDirectoryEntry(entry)) return true;
    }
    return false;
  };

  const { tab, row } = first;
  const isRes = tab === 'resident';
  const hasContent =
    row.name.trim() !== '' ||
    row.entryCode.trim() !== '' ||
    row.notes.trim() !== '' ||
    row.floor.trim() !== '' ||
    (isRes && 'areaCode' in row && row.areaCode.trim() !== '') ||
    (isRes && 'phone' in row && row.phone.trim() !== '');
  const normCards = row.cards.map((c) => normalizeCardNumber(c.device)).sort();
  const allFromBase = normCards.length > 0 && normCards.every((c) => baseSet.has(c));
  if (
    hasContent ||
    !allFromBase ||
    hasBoardZeroEntry(boardStates?.baseEntries) ||
    hasBoardZeroEntry(boardStates?.workingEntries)
  ) {
    return { kind: 'ambiguous', tab, rawCode: row.directoryCode };
  }
  return {
    kind: 'placeholder',
    tab,
    rawCode: row.directoryCode,
    cards: normCards,
  };
}

/** Normalizes a numeric card number to 5 zero-padded digits; preserves non-numeric text trimmed. */
export function normalizeCardNumber(raw: string): string {
  const trimmed = raw.trim();
  return /^\d+$/.test(trimmed) && trimmed.length <= 5 ? trimmed.padStart(5, '0') : trimmed;
}

/** Normalizes local phone text to digits only (`"123-4567"` -> `"1234567"`). */
export const normalizePhoneDigits = (raw: string): string => raw.replace(/\D/g, '');

/** Formats a 7-digit local phone number as `"123-4567"` for portal forms; leaves other lengths as digits. */
export function formatPortalPhone(raw: string): string {
  const digits = normalizePhoneDigits(raw);
  return digits.length === 7 ? `${digits.slice(0, 3)}-${digits.slice(3)}` : digits;
}

/** Normalizes a numeric directory code to `dirDigits` width; leaves blank/non-numeric trimmed. */
export function normalizeDirectoryCode(raw: string, dirDigits: number): string {
  const trimmed = raw.trim();
  return /^\d+$/.test(trimmed) ? trimmed.padStart(dirDigits, '0') : trimmed;
}

/** Maximum characters accepted by the DK Cloud resident/vendor security-level field (`limits.ts`). */
export const MAX_PORTAL_SECURITY_LEVEL_LENGTH = 2;

/** True when `value` is a numeric security level in `00`–`31` that cannot represent "no level". */
export function isRealSecurityLevelValue(value: string): boolean {
  const trimmed = value.trim();
  return /^\d+$/.test(trimmed) && Number(trimmed) >= 0 && Number(trimmed) <= 31;
}

/**
 * True when `vocab.blankSecurityLevel` is configured, fits in the 2-character portal field,
 * and does not collide with levels `00`–`31`.
 */
export function hasValidBlankSecurityLevel(vocab: PortalVocabulary = PORTAL_LABELS): boolean {
  return (
    vocab.blankSecurityLevel !== null &&
    vocab.blankSecurityLevel.length <= MAX_PORTAL_SECURITY_LEVEL_LENGTH &&
    !isRealSecurityLevelValue(vocab.blankSecurityLevel)
  );
}

/**
 * Normalizes a security level string (`""` -> `""` unset; `"0"`, `"00"` -> `"0"`; `"02"` -> `"2"`).
 * When `vocab.blankSecurityLevel` is configured and valid, that portal value also decodes to `""`.
 * A blank level is never mapped to `"1"`.
 */
export function normalizeSecurityLevel(raw: string, vocab?: PortalVocabulary): string {
  const trimmed = raw.trim();
  if (trimmed === '') return '';
  if (
    vocab &&
    hasValidBlankSecurityLevel(vocab) &&
    vocab.blankSecurityLevel !== null &&
    trimmed === vocab.blankSecurityLevel.trim()
  ) {
    return '';
  }
  return /^\d+$/.test(trimmed) ? String(Number(trimmed)) : trimmed;
}

/** Default access tuple for a blank phone record on this board image (`0xFF` -> empty, `0x01` -> `'1'/'1'`). */
export function defaultBlankAccess(names: Buffer): BlankCodeAccess {
  const byte = blankAccessByte(names);
  if (byte === 0xff) return { securityLevel: '', elevatorRef: '' };
  return {
    securityLevel: String(byte & 0x1f),
    elevatorRef: String((byte >> 5) + 1),
  };
}

/**
 * Single definition of which `(securityLevel, elevatorRef)` tuples a board profile can represent on DK Cloud.
 * Unset (`""`, `""`) is representable only on non-MemPLUS boards (`defaultAccess` = `""`/`""`).
 */
export function isAccessTupleRepresentable(
  defaultAccess: BlankCodeAccess,
  securityLevel: string,
  elevatorRef: string,
): boolean {
  const isUnset = securityLevel === '' && elevatorRef === '';
  if (isUnset) {
    return defaultAccess.securityLevel === '' && defaultAccess.elevatorRef === '';
  }
  if (!/^\d+$/.test(securityLevel) || !/^\d+$/.test(elevatorRef)) return false;
  const sec = Number(securityLevel);
  const elev = Number(elevatorRef);
  return (
    Number.isInteger(sec) &&
    sec >= 0 &&
    sec <= 30 &&
    Number.isInteger(elev) &&
    elev >= 1 &&
    elev <= 8
  );
}

/** True when a blank code's access tuple is absent/unset (`""`/`""`) or matches the profile default. */
export function isDefaultBlankAccess(
  access: BlankCodeAccess,
  defaultAccess: BlankCodeAccess,
): boolean {
  return (
    (access.securityLevel === '' && access.elevatorRef === '') ||
    (access.securityLevel === defaultAccess.securityLevel &&
      access.elevatorRef === defaultAccess.elevatorRef)
  );
}

/** Normalizes portal floor text by trimming whitespace and stripping leading zeros from integer strings. */
export function normalizeFloor(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed === '') return '';
  if (/^\d+$/.test(trimmed)) return String(Number(trimmed));
  return trimmed;
}

/** True when a normalized floor string is empty or an integer from 1 to 64 without leading zeros. */
export function isValidFloor(value: string): boolean {
  return /^(?:|[1-9]|[1-5][0-9]|6[0-4])$/.test(value);
}

/** True when a directory entry carries no name, area code, phone, entry code, floor, or cards. */
export function isBlankDirectoryEntry(entry: CloudDirectoryEntry): boolean {
  return (
    entry.name === '' &&
    entry.areaCode === '' &&
    entry.phone === '' &&
    entry.entryCode === '' &&
    entry.floor === '' &&
    entry.cards.length === 0
  );
}

/** Normalizes an elevator reference (`""`, `"0"` -> `""`; `"01"` -> `"1"`). */
export function normalizeElevatorRef(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed === '' || /^0+$/.test(trimmed)) return '';
  return /^\d+$/.test(trimmed) ? String(Number(trimmed)) : trimmed;
}

/** Converts a 7-character `"0"/"1"` day mask (`""` unset or `"0000000"` no days) to portal booleans. */
export function dayMaskToPortalDays(mask: string): DaysOfWeek {
  return {
    sun: mask[0] === '1',
    mon: mask[1] === '1',
    tue: mask[2] === '1',
    wed: mask[3] === '1',
    thu: mask[4] === '1',
    fri: mask[5] === '1',
    sat: mask[6] === '1',
  };
}

/** Converts portal day booleans to a 7-character `"0"/"1"` day mask (all false -> `"0000000"`). */
export function portalDaysToDayMask(days: DaysOfWeek): string {
  return [days.sun, days.mon, days.tue, days.wed, days.thu, days.fri, days.sat]
    .map((on) => (on ? '1' : '0'))
    .join('');
}

/** Converts 24-hour `"HH:MM"` (`""` unset) to portal 12-hour `"H:MM AM"` / `"H:MM PM"` (`"00:00 AM"` when unset). */
export function formatPortalTime12h(time24: string): string {
  const trimmed = time24.trim();
  if (trimmed === '') return '00:00 AM';
  const match = /^(\d{1,2}):(\d{2})$/.exec(trimmed);
  const hh = match?.[1];
  const mm = match?.[2];
  if (!hh || !mm) throw new Error(`Invalid 24-hour time: "${time24}"`);
  const h24 = Number(hh);
  const min = Number(mm);
  if (h24 > 23 || min > 59) throw new Error(`Invalid 24-hour time: "${time24}"`);
  const period = h24 >= 12 ? 'PM' : 'AM';
  const h12 = h24 % 12 || 12;
  return `${String(h12).padStart(2, '0')}:${mm} ${period}`;
}

/** Converts portal 12-hour `"H:MM AM"` / `"H:MM PM"` (`""` or `"00:00 AM"` unset; `"12:00 AM"` midnight) to 24-hour `"HH:MM"`. */
export function parsePortalTime12h(time12: string): string | null {
  const trimmed = time12.trim();
  if (trimmed === '') return '';
  const match = /^(\d{1,2}):(\d{2})\s*(AM|PM)$/i.exec(trimmed);
  const hh = match?.[1];
  const mm = match?.[2];
  const period = match?.[3];
  if (!hh || !mm || !period) return null;
  const h12 = Number(hh);
  const min = Number(mm);
  const upperPeriod = period.toUpperCase();
  if (h12 === 0 && min === 0 && upperPeriod === 'AM') return '';
  if (h12 < 1 || h12 > 12 || min > 59) return null;
  const h24 = (h12 % 12) + (upperPeriod === 'PM' ? 12 : 0);
  return `${String(h24).padStart(2, '0')}:${mm}`;
}

/** Returns `true` when two string multisets hold the exact same items with identical multiplicities. */
export function sameMultiset(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const sortedA = [...a].sort();
  const sortedB = [...b].sort();
  return sortedA.every((value, idx) => value === sortedB[idx]);
}

/** Computes multiset removals and additions required to transform `have` into `want`. */
export function diffMultiset(
  have: readonly string[],
  want: readonly string[],
): { toRemove: string[]; toAdd: string[] } {
  const counts = new Map<string, number>();
  for (const item of have) counts.set(item, (counts.get(item) ?? 0) + 1);
  const toAdd: string[] = [];
  for (const item of want) {
    const remaining = counts.get(item) ?? 0;
    if (remaining > 0) {
      counts.set(item, remaining - 1);
    } else {
      toAdd.push(item);
    }
  }
  const toRemove: string[] = [];
  for (const [item, remaining] of counts) {
    for (let i = 0; i < remaining; i++) toRemove.push(item);
  }
  return { toRemove: toRemove.sort(), toAdd: toAdd.sort() };
}

/**
 * Projects only the three public Tracker switches from a stored `GateTracker` object.
 * Returns `undefined` when none of `enabled`, `tracker1`, or `tracker2` is stored (for example,
 * a marker-only `tracker` object retaining server-only `prevTime1/2` / `zeroSent1/2` after revert to unset).
 */
export function publicTrackerSwitches(
  tracker:
    Pick<NonNullable<GatePrefs['tracker']>, 'enabled' | 'tracker1' | 'tracker2'> | null | undefined,
): TrackerIntent | undefined {
  if (
    !tracker ||
    (tracker.enabled === undefined &&
      tracker.tracker1 === undefined &&
      tracker.tracker2 === undefined)
  ) {
    return undefined;
  }
  return {
    enabled: tracker.enabled === true,
    tracker1: tracker.tracker1 === true,
    tracker2: tracker.tracker2 === true,
  };
}

/** Canonicalizes a Tracker intent: with master `enabled` false, both child switches are false. */
export function canonicalTrackerIntent(intent: TrackerIntent): TrackerIntent {
  return intent.enabled
    ? { enabled: true, tracker1: Boolean(intent.tracker1), tracker2: Boolean(intent.tracker2) }
    : { enabled: false, tracker1: false, tracker2: false };
}

/** Returns saved Tracker intent from `prefs.tracker` (never inferred), or `null` when absent or marker-only. */
export function trackerIntentFromPrefs(prefs?: GatePrefs | null): TrackerIntent | null {
  const switches = publicTrackerSwitches(prefs?.tracker);
  if (!switches) return null;
  return canonicalTrackerIntent(switches);
}

/**
 * Computes the `trackerUnsent` flag update for a save or undo:
 * sets `true` when canonical intent changes (including unset -> Off),
 * clears it when `tracker` is unset or marker-only, and leaves any existing flag untouched for hidden-only edits.
 */
export function trackerUnsentPatch(
  wasTracker:
    Pick<NonNullable<GatePrefs['tracker']>, 'enabled' | 'tracker1' | 'tracker2'> | null | undefined,
  nextTracker:
    Pick<NonNullable<GatePrefs['tracker']>, 'enabled' | 'tracker1' | 'tracker2'> | null | undefined,
): { trackerUnsent?: true | undefined } {
  const nextSwitches = publicTrackerSwitches(nextTracker);
  if (!nextSwitches) return { trackerUnsent: undefined };
  const wasSwitches = publicTrackerSwitches(wasTracker);
  const wasCanonical = wasSwitches ? canonicalTrackerIntent(wasSwitches) : null;
  const nextCanonical = canonicalTrackerIntent(nextSwitches);
  if (wasCanonical === null || !sameTrackerIntent(wasCanonical, nextCanonical)) {
    return { trackerUnsent: true };
  }
  return {};
}

/** Reads Tracker switches from a portal projection (`SysInfo` + `Relays.aspx`). */
export function portalTrackerOf(portal: PortalContent): TrackerIntent {
  return canonicalTrackerIntent({
    enabled: portal.systemInfo.trackerEnabled,
    tracker1: portal.relaysConfig.tracker1Enabled,
    tracker2: portal.relaysConfig.tracker2Enabled,
  });
}

/** Returns `true` when two Tracker intents agree in canonical form. */
export function sameTrackerIntent(a: TrackerIntent | null, b: TrackerIntent | null): boolean {
  if (a === null || b === null) return a === b;
  const ca = canonicalTrackerIntent(a);
  const cb = canonicalTrackerIntent(b);
  return ca.enabled === cb.enabled && ca.tracker1 === cb.tracker1 && ca.tracker2 === cb.tracker2;
}

/**
 * Projects a Series 30 board buffer triple into canonical {@link CloudState}.
 * Blank entry codes (per {@link isBlankDirectoryEntry}, where `areaCode` counts as content)
 * are omitted; cards are kept as multisets, with unassigned and raw non-BCD records preserved
 * separately for refusal checks.
 */
export function projectBoardToCloudState(
  bufs: BoardBuffers,
  working: WorkingState,
  prefs?: GatePrefs | null,
): CloudState {
  const defaultAccess = defaultBlankAccess(bufs.names);
  const dirDigits = namesDirDigits(bufs.names);
  const areaCodeMode = namesLayout(bufs.names, bufs.areaCodeMode).areaCodeMode;

  const cardsByOwner = new Map<string, string[]>();
  const unassignedCards: string[] = [];
  const rawCards: CloudRawCard[] = [];
  for (const card of working.cards) {
    const normalized = normalizeCardNumber(card.cardNumber);
    if (card.directoryCode === null) {
      rawCards.push({ cardNumber: normalized, rawCode: card.rawCode ?? '' });
      continue;
    }
    if (card.directoryCode === '') {
      unassignedCards.push(normalized);
      continue;
    }
    const owner = normalizeDirectoryCode(card.directoryCode, dirDigits);
    const list = cardsByOwner.get(owner) ?? [];
    list.push(normalized);
    cardsByOwner.set(owner, list);
  }

  const entries: Record<string, CloudDirectoryEntry> = {};
  const seenCodes = new Map<string, DirectoryTab>();
  const blankAccess: Record<string, BlankCodeAccess> = {};
  const duplicateIssues = new Map<string, Set<DirectoryTab>>();
  const blankIssueTabs = new Set<DirectoryTab>();
  const recordDup = (code: string, prevTab: DirectoryTab, tab: DirectoryTab) => {
    const tabs = duplicateIssues.get(code) ?? new Set<DirectoryTab>([prevTab]);
    tabs.add(tab);
    duplicateIssues.set(code, tabs);
  };
  for (const raw of parseNamesBin(bufs.names, bufs.areaCodeMode).directory) {
    const code = normalizeDirectoryCode(raw.directoryCode, dirDigits);
    const tab: DirectoryTab = raw.vendor ? 'vendor' : 'resident';
    if (code === '') {
      blankIssueTabs.add(tab);
      continue;
    }
    const prevTab = seenCodes.get(code);
    if (prevTab !== undefined) {
      recordDup(code, prevTab, tab);
      continue;
    }
    seenCodes.set(code, tab);
  }
  seenCodes.clear();
  for (const row of working.residents) {
    const code = normalizeDirectoryCode(row.directoryCode, dirDigits);
    const tab: DirectoryTab = row.type === 'Vendor' ? 'vendor' : 'resident';
    if (code === '') {
      blankIssueTabs.add(tab);
      continue;
    }
    const existingTab = seenCodes.get(code);
    if (existingTab !== undefined) {
      recordDup(code, existingTab, tab);
      continue;
    }
    seenCodes.set(code, tab);
    // Byte 8 = 0xFF decodes as (0, 0) in parsePhoneBin; keep "no level" distinct from level 00 (0, 1..8).
    const isNoLevel =
      (row.securityLevel === 0 || row.securityLevel === '') &&
      (row.elevatorRef === 0 || row.elevatorRef === '');
    const securityLevel = isNoLevel ? '' : normalizeSecurityLevel(String(row.securityLevel));
    const elevatorRef = isNoLevel ? '' : normalizeElevatorRef(String(row.elevatorRef));
    const entry: CloudDirectoryEntry = {
      directoryCode: code,
      tab,
      name: row.name.trimEnd(),
      // Vendors never set the board "shown" bit (bit 5), so their decoded hidden flag carries no meaning.
      hidden: tab === 'vendor' ? false : row.hidden,
      areaCode: row.areaCode.trim(),
      phone: normalizePhoneDigits(row.phone),
      entryCode: row.entryCode.trim(),
      securityLevel,
      elevatorRef,
      floor: row.floor === '' ? '' : String(row.floor),
      cards: (cardsByOwner.get(code) ?? []).sort(),
    };
    if (isBlankDirectoryEntry(entry)) {
      if (!isDefaultBlankAccess({ securityLevel, elevatorRef }, defaultAccess)) {
        blankAccess[code] = { securityLevel, elevatorRef };
      }
      continue;
    }
    entries[code] = entry;
  }
  const directoryIssues: CloudDirectoryIssue[] = [];
  if (blankIssueTabs.size > 0) {
    directoryIssues.push({
      kind: 'blank_code',
      directoryCode: '',
      tabs: [...blankIssueTabs].sort(),
    });
  }
  for (const [code, tabs] of [...duplicateIssues.entries()].sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    directoryIssues.push({ kind: 'duplicate_code', directoryCode: code, tabs: [...tabs].sort() });
  }

  unassignedCards.sort();
  rawCards.sort(
    (a, b) => a.cardNumber.localeCompare(b.cardNumber) || a.rawCode.localeCompare(b.rawCode),
  );

  return {
    source: 'board',
    dirDigits,
    areaCodeMode,
    settings: { ...working.settings },
    undecodedSettings: [],
    entries,
    defaultAccess,
    blankAccess,
    directoryIssues,
    unassignedCards,
    rawCards,
    extra: { ...(working.extra ?? {}) },
    tracker: trackerIntentFromPrefs(prefs),
    displayMode: null,
  };
}

function recordPortalEntry(
  entries: Record<string, CloudDirectoryEntry>,
  blankAccess: Record<string, BlankCodeAccess>,
  issuesByCode: Map<string, Set<DirectoryTab>>,
  defaultAccess: BlankCodeAccess,
  entry: CloudDirectoryEntry,
): void {
  const code = entry.directoryCode;
  if (code === '') {
    const tabs = issuesByCode.get('') ?? new Set<DirectoryTab>();
    tabs.add(entry.tab);
    issuesByCode.set('', tabs);
    return;
  }
  const existing = entries[code];
  if (existing) {
    const tabs = issuesByCode.get(code) ?? new Set<DirectoryTab>([existing.tab]);
    tabs.add(entry.tab);
    issuesByCode.set(code, tabs);
    return;
  }
  if (
    isBlankDirectoryEntry(entry) &&
    !isDefaultBlankAccess(
      { securityLevel: entry.securityLevel, elevatorRef: entry.elevatorRef },
      defaultAccess,
    )
  ) {
    blankAccess[code] = { securityLevel: entry.securityLevel, elevatorRef: entry.elevatorRef };
  }
  // Retain blank portal rows so planning updates them in place instead of issuing a colliding add.
  entries[code] = entry;
}

/** Projects a single portal resident or vendor row into canonical {@link CloudDirectoryEntry}. */
export function projectPortalRow(
  row: Resident | Vendor,
  tab: DirectoryTab,
  padWidth: number,
  vocab?: PortalVocabulary,
): CloudDirectoryEntry {
  const isRes = tab === 'resident';
  return {
    directoryCode: normalizeDirectoryCode(row.directoryCode, padWidth),
    tab,
    name: row.name.trimEnd(),
    hidden: isRes && 'hide' in row ? row.hide : false,
    areaCode: isRes && 'areaCode' in row ? row.areaCode.trim() : '',
    phone: isRes && 'phone' in row ? normalizePhoneDigits(row.phone) : '',
    entryCode: row.entryCode.trim(),
    securityLevel: normalizeSecurityLevel(row.securityLevel, vocab),
    elevatorRef: normalizeElevatorRef(row.elevatorRefno),
    floor: normalizeFloor(row.floor),
    cards: row.cards.map((c) => normalizeCardNumber(c.device)).sort(),
  };
}
/**
 * Projects a live DK Cloud {@link PortalContent} into canonical {@link CloudState}.
 * Enforces cross-tab `directoryCode` uniqueness across Residents and Vendors and preserves
 * duplicate cards as a multiset.
 */
export function projectPortalToCloudState(
  portal: PortalContent,
  options: ProjectPortalOptions,
): CloudState {
  const vocab = options.vocab ?? PORTAL_LABELS;
  const digitsText = portal.systemInfo.digitsInDirCode.trim();
  const parsedDigits = /^[1-4]$/.test(digitsText) ? Number(digitsText) : null;
  const padWidth = options.dirDigits ?? parsedDigits ?? 3;
  const defaultAccess: BlankCodeAccess =
    options.blankLevel === '1'
      ? { securityLevel: '1', elevatorRef: '1' }
      : { securityLevel: '', elevatorRef: '' };
  const entries: Record<string, CloudDirectoryEntry> = {};
  const blankAccess: Record<string, BlankCodeAccess> = {};
  const issuesByCode = new Map<string, Set<DirectoryTab>>();

  const zeroRow = classifyPortalZeroRow(portal, options.baseUnassignedCards ?? []);
  const unassignedCards: string[] = [];
  if (zeroRow.kind === 'placeholder') {
    unassignedCards.push(...zeroRow.cards);
  }
  for (const r of portal.residents) {
    if (
      zeroRow.kind === 'placeholder' &&
      zeroRow.tab === 'resident' &&
      r.directoryCode === zeroRow.rawCode
    ) {
      continue;
    }
    recordPortalEntry(
      entries,
      blankAccess,
      issuesByCode,
      defaultAccess,
      projectPortalRow(r, 'resident', padWidth, vocab),
    );
  }
  for (const v of portal.vendors) {
    if (
      zeroRow.kind === 'placeholder' &&
      zeroRow.tab === 'vendor' &&
      v.directoryCode === zeroRow.rawCode
    ) {
      continue;
    }
    recordPortalEntry(
      entries,
      blankAccess,
      issuesByCode,
      defaultAccess,
      projectPortalRow(v, 'vendor', padWidth, vocab),
    );
  }
  unassignedCards.sort();

  const directoryIssues: CloudDirectoryIssue[] = [...issuesByCode.entries()]
    .map(([code, tabs]) => ({
      kind: code === '' ? ('blank_code' as const) : ('duplicate_code' as const),
      directoryCode: code,
      tabs: [...tabs].sort(),
    }))
    .sort((a, b) => a.directoryCode.localeCompare(b.directoryCode));

  const decodedAreaCodeMode = decodePortalAreaCodeLabel(portal.systemInfo.areaCodes, vocab);
  const { settings, undecoded } = options.decodeSettings(portal, vocab);

  return {
    source: 'portal',
    dirDigits: parsedDigits,
    areaCodeMode: decodedAreaCodeMode,
    settings,
    undecodedSettings: undecoded,
    entries,
    defaultAccess,
    blankAccess,
    directoryIssues,
    unassignedCards,
    rawCards: [],
    extra: {},
    tracker: portalTrackerOf(portal),
    displayMode: portal.systemMessage.mode,
  };
}
