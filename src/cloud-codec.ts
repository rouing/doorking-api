/**
 * @module src/cloud-codec
 *
 * Single table-driven DK Cloud codec catalog (`CLOUD_SETTING_CODECS`) driving portal field reads
 * (`value | absent | unknown`), board/portal comparisons (`same | different | unknown`),
 * `cannotHold` / `cannotWrite` refusals, ordered step planning (Tracker enabled before screens
 * that need it and disabled after them) with pure
 * `applyStepToPortal` chaining, single-moving-state unfinished-plan replay (`PendingReplay`),
 * conflict checking (`checkPortalConflicts`), post-apply verification (`verifyPostApplyIntent`),
 * and frozen-intent SOAP round-trip verification (`verifyCloudSend`).
 */

import { GATE_SETTING_FIELDS } from './gate-settings.ts';
import {
  MAX_PORTAL_SECURITY_LEVEL_LENGTH,
  PORTAL_LABELS,
  canonicalTrackerIntent,
  classifyPortalZeroRow,
  dayMaskToPortalDays,
  decodePortalAreaCodeLabel,
  decodePortalMemoryLabel,
  diffMultiset,
  formatPortalPhone,
  formatPortalTime12h,
  hasUnverifiedApbLabels,
  hasValidBlankSecurityLevel,
  isAccessTupleRepresentable,
  isBlankDirectoryEntry,
  isValidFloor,
  normalizeCardNumber,
  normalizeDirectoryCode,
  parsePortalTime12h,
  portalDaysToDayMask,
  portalTrackerOf,
  projectBoardToCloudState,
  projectPortalRow,
  projectPortalToCloudState,
  sameMultiset,
  sameTrackerIntent,
  type CloudDirectoryEntry,
  type CloudState,
  type PortalVocabulary,
  type TrackerIntent,
  type ZeroRowClassification,
} from './cloud-state.ts';
import type {
  AppliedStepRecord,
  CarriedNotes,
  CloudStep,
  HolidayEntry,
  HoldOpenSlot,
  PlannedOwnerBefore,
  PortalCard,
  PortalContent,
  RelayConfig,
  RelaysExpectedBefore,
  RelayToneConfig,
  Resident,
  ResidentBeforeState,
  SecurityLevelConfig,
  StagedResidentInput,
  StagedVendorInput,
  SystemInfoUpdate,
  TrackerRange,
  Vendor,
  VendorBeforeState,
} from './cloud-wire.ts';
import type { WorkingState } from './gate-state.ts';
import type { BoardBuffers } from './residents-edit.ts';
import {
  collectSettingDormancyNotes,
  type AreaCodeMode,
  type BoardFiles,
  type CloudConflictItem,
  type DormantNote,
  type GateCapabilities,
  type GatePrefs,
  type SendBlocker,
  type SendChange,
} from './types.ts';

/** Result of reading a single setting from a DK Cloud portal projection. */
export type PortalFieldRead =
  { status: 'value'; value: string } | { status: 'absent' } | { status: 'unknown'; reason: string };

/** Result of comparing two values across board or portal surfaces (`unknown` never equals). */
export type FieldCompareResult = 'same' | 'different' | 'unknown';

/** Detailed setting comparison distinguishing absent controls from unknown reads and values. */
export type PortalSettingComparison =
  | { status: 'same'; portalValue: string }
  | { status: 'different'; portalValue: string }
  | { status: 'absent' }
  | { status: 'unknown'; reason: string };

/**
 * Portal projection fields excluded from exact post-apply comparison, with the
 * reason DK Cloud may change each value independently of a planned step.
 */
export const PORTAL_POST_APPLY_EXCLUDED_FIELDS = Object.freeze({
  fetchedAt: {
    fields: Object.freeze(['fetchedAt'] as const),
    reason: 'capture timestamp updated on every portal fetch',
  },
  addedOwnerId: {
    fields: Object.freeze(['id'] as const),
    reason: 'database row id assigned by DK Cloud when adding a resident or vendor',
  },
  ownerCardSummary: {
    fields: Object.freeze(['device', 'multiDevice', 'extraDevices', 'deviceType'] as const),
    reason:
      'grid summary columns (device, multiDevice, extraDevices, deviceType) derived from the row card list',
  },
  revealedExpansionRelayMeta: {
    fields: Object.freeze(['header', 'description', 'holdOpen'] as const),
    reason:
      'portal-owned header, description, and holdOpen on expansion relays 3..18 newly revealed by enabling Tracker',
  },
  relayHoldOpenIndicator: {
    fields: Object.freeze(['holdOpen'] as const),
    reason: 'read-only Relays.aspx indicator derived from the Hold Open view (AA-6)',
  },
});

/** Source selected by {@link resolveTrackerTarget}. */
export type TrackerTargetSource = 'saved' | 'proven' | 'before_chain' | 'live';

/** Resolved single Tracker target used consistently by conflicts, planning, and post-apply. */
export interface ResolvedTrackerTarget {
  value: TrackerIntent | null;
  source: TrackerTargetSource | null;
}

/**
 * Resolves the single authoritative Tracker target before planning:
 * `saved` -> `proven` -> `beforeChain` -> `live`.
 */
export function resolveTrackerTarget(input: {
  saved: TrackerIntent | null;
  proven: TrackerIntent | null;
  beforeChain: TrackerIntent | null;
  live: TrackerIntent | null;
}): ResolvedTrackerTarget {
  if (input.saved !== null) return { value: input.saved, source: 'saved' };
  if (input.proven !== null) return { value: input.proven, source: 'proven' };
  if (input.beforeChain !== null) return { value: input.beforeChain, source: 'before_chain' };
  if (input.live !== null) return { value: input.live, source: 'live' };
  return { value: null, source: null };
}

/**
 * Returns the Tracker value to carry as `beforeChain` when beginning to apply:
 * keeps the previous unfinished operation's stored value if present, otherwise uses
 * Tracker as preflight found it.
 */
export function nextBeforeChainTracker(
  previous: TrackerIntent | null,
  preflight: TrackerIntent | null,
): TrackerIntent | null {
  return previous ?? preflight;
}

/** One table-driven codec entry mapping a `gate-settings.ts` key to its DK Cloud portal surface. */
export interface CloudSettingCodec {
  readonly key: string;
  readonly encodeBoard: (value: string) => Buffer;
  readonly decodeBoard: (bytes: Buffer) => string;
  readonly readPortal: (portal: PortalContent, vocab: PortalVocabulary) => PortalFieldRead;
  readonly equals: (a: string, b: string, surface: 'board' | 'portal') => boolean;
  readonly isEmpty: (value: string) => boolean;
  readonly cannotHold: (value: string, settings: Readonly<Record<string, string>>) => string | null;
  readonly cannotWrite: (
    value: string,
    portal: PortalContent,
    settings: Readonly<Record<string, string>>,
    vocab: PortalVocabulary,
  ) => string | null;
}

/**
 * Keys in `gate-settings.ts` that are read-only / board-managed identity fields
 * and therefore intentionally absent from {@link CLOUD_SETTING_CODECS}.
 */
export const BOARD_MANAGED_ONLY_KEYS: ReadonlySet<string> = new Set([
  'masterCode',
  'dialType',
  'multipleSystems',
  'systemMemory',
  'memoryChips',
  'downloadStamp1',
  'downloadStamp2',
]);

/** Board-managed keys verified on check-pull (excludes the two download timestamps). */
export const BOARD_MANAGED_CHECK_PULL_KEYS: readonly string[] = Object.freeze([
  'masterCode',
  'dialType',
  'multipleSystems',
  'systemMemory',
  'memoryChips',
]);

/**
 * Explicit list of portal projection fields that are intentionally not compared against
 * board state, each paired with its reason. Enforced by the completeness test.
 */
export const PORTAL_NOT_COMPARED_FIELDS: Readonly<Record<string, string>> = Object.freeze({
  residentSettings: 'Portal-only UI column headers; not stored in Series 30 board files.',
  fetchedAt: 'Projection capture timestamp metadata.',
  deviceAssociations:
    'Range-label rows only; do not activate codes. Mass-enabled cards are refused from board bytes (rawCards).',
  'systemInfo.memory': 'Checked against board systemMemory at preflight and on check-pull.',
  'systemInfo.antiPassBackEnabled': 'Portal capability flag; board memoryChips checked on pull.',
  'systemInfo.serviceType': 'Portal telecom metadata; not stored in board files.',
  'systemInfo.modelNumber': 'Portal hardware model metadata; not stored in board files.',
  'systemInfo.areaCodesOptions': 'Read-only dropdown option list checked only on write.',
  'systemInfo.transactionsEnabled': 'Portal transaction log option; not in names.bin settings.',
  'systemInfo.interfaceWith': 'Portal peripheral flag; not in names.bin settings.',
  'systemInfo.multipleSystems':
    'Checked against board multipleSystems at preflight and on check-pull.',
  'systemInfo.baudRate': 'Portal serial metadata; not in names.bin settings.',
  'systemInfo.timeZone': 'Portal display timezone metadata; not in names.bin settings.',
  'relaysConfig.tracker1Available':
    'Portal UI visibility flag controlled by Tracker master switch.',
  'relaysConfig.tracker2Available':
    'Portal UI visibility flag controlled by Tracker master switch.',
  'resident.id': 'Portal row ID; rows are addressed by exact directoryCode.',
  'resident.notes': 'Portal-only metadata preserved untouched and carried across tab switch.',
  'resident.deviceType': 'Portal display label; cards multiset is compared instead.',
  'resident.device': 'Portal primary device column; parsed into cards multiset.',
  'resident.multiDevice': 'Portal display flag; parsed into cards multiset.',
  'resident.extraDevices': 'Portal extra device column; parsed into cards multiset.',
  'vendor.id': 'Portal row ID; rows are addressed by exact directoryCode.',
  'vendor.notes': 'Portal-only metadata preserved untouched and carried across tab switch.',
  'vendor.deviceType': 'Portal display label; cards multiset is compared instead.',
  'vendor.device': 'Portal primary device column; parsed into cards multiset.',
  'vendor.multiDevice': 'Portal display flag; parsed into cards multiset.',
  'vendor.extraDevices': 'Portal extra device column; parsed into cards multiset.',
  'securityLevel.description': 'Portal-only label preserved untouched.',
  'securityLevel.timeZoneLabel': 'Portal-only button text flipped by holidaysForSecurityLevels.',
  'securityLevel.isHolidayMode': 'Portal-only flag derived from holidaysForSecurityLevels.',
  'securityLevel.floor.label': 'Portal-only floor label preserved untouched.',
  'holiday.name': 'Portal-only holiday name preserved untouched.',
  'relay.header': 'Portal-only relay header label.',
  'relay.holdOpen': 'Portal-only hold-open indicator.',
  'relay.description': 'Portal-only relay description preserved untouched.',
  'antiPassBack.modeOptions': 'Read-only dropdown option list checked only on write.',
  'antiPassBack.recordFacilityCounterEveryOptions':
    'Read-only dropdown option list checked only on write.',
});

const FIELD_BY_KEY = new Map(GATE_SETTING_FIELDS.map((field) => [field.key, field]));
const HOLD_OPEN_LABELS = ['1', '2', '3', '4', '5', '6', '7', 'Hol'] as const;
const HOLD_OPEN_SLOT_IDS = [1, 2, 3, 4, 5, 6, 7, 999] as const;

const DAY_MASK_PAIR: ReadonlyMap<string, readonly [string, string]> = new Map<
  string,
  readonly [string, string]
>([
  ...HOLD_OPEN_LABELS.map((lbl): readonly [string, readonly [string, string]] => [
    `holdOpen${lbl}Days`,
    [`holdOpen${lbl}Begin`, `holdOpen${lbl}End`],
  ]),
  ...Array.from({ length: 29 }, (_, i) => i + 2).flatMap((lvl) =>
    ([1, 2, 3, 4] as const).map((tz): readonly [string, readonly [string, string]] => [
      `sec${lvl}tz${tz}Days`,
      [`sec${lvl}tz${tz}Begin`, `sec${lvl}tz${tz}End`],
    ]),
  ),
]);

const valueRead = (value: string): PortalFieldRead => ({ status: 'value', value });
const absentRead: PortalFieldRead = { status: 'absent' };
const unknownRead = (reason: string): PortalFieldRead => ({ status: 'unknown', reason });

const strictEquals = (a: string, b: string): boolean => a === b;
const defaultIsEmpty = (v: string): boolean => v === '' || /^0+$/.test(v);
const boolIsEmpty = (v: string): boolean => v === '' || v === 'No';
const dayMaskEquals = (a: string, b: string): boolean => {
  if (a === b) return true;
  const norm = (v: string) => (v === '' ? '0000000' : v);
  return norm(a) === norm(b);
};
const low3BitsEquals = (a: string, b: string, surface: 'board' | 'portal'): boolean =>
  surface === 'portal' ? a.slice(0, 3) === b.slice(0, 3) : a === b;

const isUnsetOrNoneDays = (value: string): boolean => value === '' || value === '0000000';

const gateBlocker = (code: string, item: string, extraAdvice?: string): SendBlocker => ({
  source: 'dk_cloud',
  code,
  message: `DK Cloud can't hold ${item} on this gate. Undoing edits won't help. ${extraAdvice ?? 'To send now, disable DK Cloud and send directly.'}`,
});

const blankSecurityLevelBlocker = (code: string, change?: SendChange): SendBlocker => ({
  source: 'dk_cloud',
  code: 'CLOUD_BLANK_SECURITY_LEVEL_UNSUPPORTED',
  ...(change ? { change } : {}),
  message: `Directory code ${code} has a blank security level, and DK Cloud's blank-level format isn't confirmed yet. Give this person a security level, or undo this change to send the rest.`,
});

const invalidBlankSecurityLevelBlocker = (): SendBlocker =>
  gateBlocker(
    'CLOUD_BLANK_SECURITY_LEVEL_INVALID',
    `a blank security level label longer than ${MAX_PORTAL_SECURITY_LEVEL_LENGTH} characters or conflicting with a real level (00–31)`,
  );

const cardNotesUnreadableBlocker = (tab: 'resident' | 'vendor'): SendBlocker => ({
  source: 'dk_cloud',
  code: 'CLOUD_CARD_NOTES_UNREADABLE',
  message: `DK Cloud couldn't read card notes for a ${tab}. Refresh or check it in DK Cloud before deleting.`,
});

function settingChange(key: string, from: string, to: string): SendChange {
  const label = FIELD_BY_KEY.get(key)?.name ?? key;
  // Setting values stay out of blockers/changes.
  return {
    key: `setting:${key}`,
    label,
    change: 'changed',
    fields: [
      {
        field: label,
        from: from === '' ? 'empty' : 'set',
        to: to === '' ? 'empty' : 'set',
        fieldKey: key,
      },
    ],
  };
}

const editBlocker = (code: string, setting: string, change?: SendChange): SendBlocker => ({
  source: 'dk_cloud',
  code,
  ...(change ? { change } : {}),
  message: `${setting} can't be changed through DK Cloud. Undo this change to send the rest.`,
});

const absentEditBlocker = (setting: string, change?: SendChange): SendBlocker => ({
  source: 'dk_cloud',
  code: 'SEND_UNSUPPORTED_DK_CLOUD',
  ...(change ? { change } : {}),
  message: `${setting} isn't on DK Cloud for this gate. Undo this change to send the rest.`,
});

const apbLabelsBlocker = (): SendBlocker => ({
  source: 'dk_cloud',
  code: 'CLOUD_APB_LABELS_UNVERIFIED',
  message: "DK Cloud's anti-passback options haven't been confirmed yet.",
});

const portalRepairBlocker = (fields: readonly string[]): SendBlocker => ({
  source: 'dk_cloud',
  code: 'CLOUD_PORTAL_UNKNOWN',
  message: `DK Cloud has ${fields.join(', ')} that can't be compared. Fix it in DK Cloud, then send again.`,
});

const displayLineWebsiteBlocker = (): SendBlocker => ({
  source: 'dk_cloud',
  code: 'SEND_UNSUPPORTED_DK_CLOUD',
  message:
    '8-line display text differs between this gate and DK Cloud. Change it on the DoorKing website to match the gate, then send.',
});

/** Returns `displayLine1..8` keys whose non-blank Single Line portal value differs from `working`. */
function collectNonWritableDisplayLineDiffs(
  working: CloudState,
  portal: PortalContent,
  vocab: PortalVocabulary,
): string[] {
  if (portal.systemMessage.mode !== 'Single Line') return [];
  const diffs: string[] = [];
  for (const codec of CLOUD_SETTING_CODECS) {
    if (!codec.key.startsWith('displayLine')) continue;
    const cmp = inspectSettingWithPortal(codec, working.settings[codec.key] ?? '', portal, vocab);
    if (cmp.status === 'different') diffs.push(codec.key);
  }
  return diffs;
}

/** Formats the actionable `CLOUD_UNASSIGNED_CARD` blocker message; names card numbers only when supplied for a human gate admin. */
export function formatUnassignedCardBlockerMessage(cards?: readonly string[]): string {
  if (cards && cards.length > 0) {
    const label = cards.length === 1 ? `card ${cards[0]}` : `cards ${cards.join(', ')}`;
    const pronoun = cards.length === 1 ? 'it' : 'them';
    return `Unassigned ${label} cannot be sent through DK Cloud. Assign ${pronoun} to a person (or assign and delete ${pronoun}), then send.`;
  }
  return 'Unassigned cards cannot be sent through DK Cloud. Assign each card to a person (or assign and delete it), then send.';
}

/**
 * Classifies a hazard as gate-level (present in `base`, so Undo won't help), edit-level
 * (present only in `working`), or absent. Every blocker uses this rule.
 */
function classifyBlocker(
  baseHasProblem: boolean,
  workingHasProblem: boolean,
  gate: () => SendBlocker,
  edit: () => SendBlocker,
): SendBlocker | null {
  if (baseHasProblem) return gate();
  if (workingHasProblem) return edit();
  return null;
}

function portalDirDigits(portal: PortalContent, override?: number | null): number {
  if (override !== undefined && override !== null) return override;
  const digitsText = portal.systemInfo.digitsInDirCode.trim();
  return /^[1-4]$/.test(digitsText) ? Number(digitsText) : 3;
}

interface DuplicateCardOwnerRef {
  tab: 'resident' | 'vendor';
  directoryCode: string;
}

interface LiveCardNoteMap {
  notes: Map<string, string | null>;
  duplicateOwners: DuplicateCardOwnerRef[];
}

/**
 * Single source of truth for live portal card notes and portal-only duplicate cards.
 * Both `carryNotes` and `buildDirectorySteps` read this map so notes never disagree.
 * Duplicate owner refs carry only `{ tab, directoryCode }` — never names or card numbers.
 */
function collectLiveCardNotes(portal: PortalContent, dirDigits: number): LiveCardNoteMap {
  const notes = new Map<string, string | null>();
  const ownersByCard = new Map<string, DuplicateCardOwnerRef[]>();
  const addRow = (tab: 'resident' | 'vendor', row: Resident | Vendor) => {
    const code = normalizeDirectoryCode(row.directoryCode, dirDigits);
    for (const card of row.cards) {
      const cardNum = normalizeCardNumber(card.device);
      const owners = ownersByCard.get(cardNum) ?? [];
      owners.push({ tab, directoryCode: code });
      ownersByCard.set(cardNum, owners);
      if (!notes.has(cardNum)) {
        notes.set(cardNum, card.notes);
      } else if (card.notes === null) {
        notes.set(cardNum, null);
      }
    }
  };
  for (const r of portal.residents) addRow('resident', r);
  for (const v of portal.vendors) addRow('vendor', v);

  const dupOwnerMap = new Map<string, DuplicateCardOwnerRef>();
  for (const owners of ownersByCard.values()) {
    if (owners.length <= 1) continue;
    for (const ref of owners) {
      const key = `${ref.tab}:${ref.directoryCode}`;
      if (!dupOwnerMap.has(key)) dupOwnerMap.set(key, ref);
    }
  }
  const duplicateOwners = [...dupOwnerMap.values()].sort(
    (a, b) => a.tab.localeCompare(b.tab) || a.directoryCode.localeCompare(b.directoryCode),
  );
  return { notes, duplicateOwners };
}

function requireSettingField(key: string) {
  const field = FIELD_BY_KEY.get(key);
  if (!field) throw new Error(`Unknown gate setting key in cloud codec table: ${key}`);
  return field;
}

function secondsToMss(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed === '') return '';
  const total = Number(trimmed);
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}

function mssToSeconds(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed === '') return '';
  // eslint-disable-next-line security/detect-unsafe-regex -- bounded duration format
  const match = /^(?:(\d{1,2}):)?(\d{1,3})$/.exec(trimmed);
  const minsPart = match?.[1];
  const secsPart = match?.[2];
  if (!match || !secsPart) return null;
  const mins = minsPart ? Number(minsPart) : 0;
  const secs = Number(secsPart);
  if (minsPart !== undefined && secs > 59) return null;
  const total = mins * 60 + secs;
  return total >= 0 && total <= 254 ? String(total) : null;
}

function decodeRelayTime(portal: PortalContent, index: number): PortalFieldRead {
  const row = portal.relaysConfig.relays.find((r) => r.index === index);
  if (!row) return absentRead;
  const trimmed = row.time.trim();
  if (!/^\d{1,2}$/.test(trimmed)) return unknownRead(`unreadable relay ${index} time`);
  return valueRead(String(Number(trimmed)));
}

function decodeRelayTone(
  portal: PortalContent,
  index: 0 | 1 | 2,
  prop: 'momentary' | 'hold' | 'release' | 'hold1Hr',
): PortalFieldRead {
  const row = portal.systemInfo.relays.find((r) => r.relayIndex === index);
  if (!row) return absentRead;
  const trimmed = row[prop].trim();
  if (trimmed !== '' && !/^[1-9]$/.test(trimmed)) {
    return unknownRead(`unreadable relay ${index} ${prop} tone`);
  }
  return valueRead(trimmed);
}

function decodeRelayBitmask(portal: PortalContent, prop: 'postal' | 'rotary'): PortalFieldRead {
  const bits = Array<string>(8).fill('0');
  let found = 0;
  for (const idx of [0, 1, 2] as const) {
    const row = portal.systemInfo.relays.find((r) => r.relayIndex === idx);
    if (!row) continue;
    found++;
    bits[idx] = row[prop] ? '1' : '0';
  }
  if (found === 0) return absentRead;
  if (found < 3) return unknownRead(`incomplete relay ${prop} controls`);
  return valueRead(bits.join(''));
}

function decodeRelayRange(
  portal: PortalContent,
  index: 0 | 1 | 2,
  prop: 'entryCodeFrom' | 'entryCodeTo',
): PortalFieldRead {
  const row = portal.systemInfo.relays.find((r) => r.relayIndex === index);
  if (!row) return absentRead;
  const trimmed = row[prop].trim();
  if (trimmed === '') return valueRead('');
  if (!/^\d{1,4}$/.test(trimmed)) return unknownRead(`unreadable relay ${index} ${prop}`);
  return valueRead(trimmed.padStart(4, '0'));
}

function decodeSparseBits(
  map: Record<number, boolean> | undefined,
  length: number,
  startIndex: number,
): PortalFieldRead {
  if (!map) return absentRead;
  let out = '';
  for (let i = 0; i < length; i++) {
    out += map[startIndex + i] === true ? '1' : '0';
  }
  return valueRead(out);
}

function decodeRelayListMap(map: Record<number, boolean> | undefined): PortalFieldRead {
  if (!map) return absentRead;
  return valueRead(
    Object.entries(map)
      .filter(([, checked]) => checked)
      .map(([key]) => Number(key))
      .filter((n) => Number.isInteger(n) && n >= 0 && n <= 18)
      .sort((a, b) => a - b)
      .join(','),
  );
}

function readChoiceByLabel(
  table: Readonly<Record<string, string | null>>,
  label: string,
  settingKey: string,
): PortalFieldRead {
  const trimmed = label.trim();
  if (!trimmed) return unknownRead(`blank ${settingKey} label`);
  for (const [canonical, portalLabel] of Object.entries(table)) {
    if (portalLabel !== null && portalLabel === trimmed) return valueRead(canonical);
  }
  return unknownRead(`unrecognized ${settingKey} label`);
}

function readPortalTime12h(raw: string, settingKey: string): PortalFieldRead {
  const parsed = parsePortalTime12h(raw);
  return parsed === null ? unknownRead(`unreadable ${settingKey} time`) : valueRead(parsed);
}

function decodeHoldOpenSlot(
  portal: PortalContent,
  slotId: 1 | 2 | 3 | 4 | 5 | 6 | 7 | 999,
): HoldOpenSlot | null {
  return portal.holdOpen.find((s) => s.slot === slotId) ?? null;
}

function decodeSecurityConfig(
  portal: PortalContent,
  level: number,
  tz: 1 | 2 | 3 | 4,
): SecurityLevelConfig | null {
  const key = `${String(level).padStart(2, '0')}:${tz}`;
  return portal.securityLevels[key] ?? null;
}

function checkPortalLabelWrite(
  table: Readonly<Record<string, string | null>>,
  options: readonly string[],
  settingName: string,
  to: string,
): string | null {
  const label = table[to];
  if (!label) return `${settingName} option "${to}" has not been confirmed yet`;
  if (!options.includes(label)) {
    return `${settingName} option "${label}" is not available on this gate`;
  }
  return null;
}

const RE_SEC_RELAYS = /^sec(\d+)tz([1-4])Relays$/;
const RE_SEC_FLOORS = /^sec(\d+)tz([1-4])Floors$/;
const RE_HOLD_OPEN_RELAY = /^holdOpenRelay(\d+)$/;
const RE_ELEV_REF = /^elevator([1-8])Elevators$/;
const RE_RELAY_ELEV = /^relay(\d+)Elevators$/;

function checkSparseControlPresence(
  key: string,
  value: string,
  portal: PortalContent,
): string | null {
  if (
    !key.endsWith('Relays') &&
    !key.endsWith('Floors') &&
    !key.endsWith('Elevators') &&
    !key.startsWith('holdOpenRelay') &&
    key !== 'apbRelaysIn' &&
    key !== 'apbRelaysOut'
  ) {
    return null;
  }
  const secRelays = RE_SEC_RELAYS.exec(key);
  if (secRelays) {
    const cfg = decodeSecurityConfig(
      portal,
      Number(secRelays[1]),
      Number(secRelays[2]) as 1 | 2 | 3 | 4,
    );
    if (!cfg) return value === '0'.repeat(19) || value === '' ? null : key;
    for (let r = 0; r < 19; r++) {
      if (value[r] === '1' && cfg.relays[r] === undefined) return `${key} relay ${r}`;
    }
    return null;
  }
  const secFloors = RE_SEC_FLOORS.exec(key);
  if (secFloors) {
    const cfg = decodeSecurityConfig(
      portal,
      Number(secFloors[1]),
      Number(secFloors[2]) as 1 | 2 | 3 | 4,
    );
    if (!cfg) return value === '' ? null : key;
    for (const part of value.split(',').filter(Boolean)) {
      if (cfg.floors[Number(part)] === undefined) return `${key} floor ${part}`;
    }
    return null;
  }
  const holdRelay = RE_HOLD_OPEN_RELAY.exec(key);
  if (holdRelay) {
    const relay = Number(holdRelay[1]);
    for (let i = 0; i < HOLD_OPEN_SLOT_IDS.length; i++) {
      if (value[i] !== '1') continue;
      const slot = decodeHoldOpenSlot(portal, HOLD_OPEN_SLOT_IDS[i] ?? 1);
      if (slot?.relays[relay] === undefined) return `${key} slot ${HOLD_OPEN_LABELS[i]}`;
    }
    return null;
  }
  const elevRef = RE_ELEV_REF.exec(key);
  if (elevRef) {
    const idx = Number(elevRef[1]);
    const ref = portal.elevatorReferences.find((r) => r.index === idx);
    if (!ref) return value === '00000000' || value === '' ? null : key;
    for (let e = 1; e <= 8; e++) {
      if (value[e - 1] === '1' && ref.elevators[e] === undefined) return `${key} elevator ${e}`;
    }
    return null;
  }
  const relayElev = RE_RELAY_ELEV.exec(key);
  if (relayElev) {
    const relay = Number(relayElev[1]);
    const row = portal.relayElevator.matrix[relay];
    if (!row) return value === '00000000' || value === '' ? null : key;
    for (let e = 1; e <= 8; e++) {
      if (value[e - 1] === '1' && row[e] === undefined) return `${key} elevator ${e}`;
    }
    return null;
  }
  if (key === 'apbRelaysIn' || key === 'apbRelaysOut') {
    const map =
      key === 'apbRelaysIn' ? portal.antiPassBack.relaysIn : portal.antiPassBack.relaysOut;
    for (const part of value.split(',').filter(Boolean)) {
      if (map[Number(part)] === undefined) return `${key} relay ${part}`;
    }
  }
  return null;
}

function makeCodec(
  key: string,
  readPortal: CloudSettingCodec['readPortal'],
  options?: {
    equals?: CloudSettingCodec['equals'];
    isEmpty?: CloudSettingCodec['isEmpty'];
    cannotHold?: CloudSettingCodec['cannotHold'];
    cannotWrite?: CloudSettingCodec['cannotWrite'];
  },
): CloudSettingCodec {
  const field = requireSettingField(key);
  const encode = field.type.encode;
  if (!encode) throw new Error(`Setting ${key} has no board encoder`);
  const isEmpty = options?.isEmpty ?? defaultIsEmpty;
  const cannotHold: CloudSettingCodec['cannotHold'] = (value, settings) => {
    if (value.startsWith('? (')) return `raw value in ${key}`;
    return options?.cannotHold?.(value, settings) ?? null;
  };
  const cannotWrite: CloudSettingCodec['cannotWrite'] = (value, portal, settings, vocab) => {
    const holdErr = cannotHold(value, settings);
    if (holdErr) return holdErr;
    const extraErr = options?.cannotWrite?.(value, portal, settings, vocab);
    if (extraErr) return extraErr;
    const read = readPortal(portal, vocab);
    if (read.status === 'unknown') return read.reason;
    if (read.status === 'absent') return `${key} is absent on the portal`;
    const sparseErr = checkSparseControlPresence(key, value, portal);
    if (sparseErr) return sparseErr;
    return null;
  };
  return {
    key,
    encodeBoard: encode,
    decodeBoard: field.type.decode,
    readPortal,
    equals: options?.equals ?? strictEquals,
    isEmpty,
    cannotHold,
    cannotWrite,
  };
}

function checkDayMaskHold(key: string, value: string, settings: Readonly<Record<string, string>>) {
  if (value !== '' && !/^[01]{7}$/.test(value)) return `invalid day mask in ${key}`;
  const pair = DAY_MASK_PAIR.get(key);
  if (!pair) return null;
  const hasTimes = (settings[pair[0]] ?? '') !== '' || (settings[pair[1]] ?? '') !== '';
  if (hasTimes && isUnsetOrNoneDays(value)) return `unset/no days on timed row ${key}`;
  return null;
}

function checkRelayTimeHold(value: string): string | null {
  if (!/^\d{1,3}$/.test(value) || Number(value) > 99) return 'relay strike time over 99 seconds';
  return null;
}

function checkElevatorTimeHold(value: string): string | null {
  if (value === '0') return 'elevator time 0:00';
  if (value !== '' && (!/^\d{1,3}$/.test(value) || Number(value) > 254)) {
    return 'elevator time outside 0:01–4:14';
  }
  return null;
}

function checkLow3BitsHold(key: string, value: string): string | null {
  if (!/^[01]{3}00000$/.test(value)) return `bits 3–7 in ${key}`;
  return null;
}

function checkApbDayListHold(value: string): string | null {
  if (!/^[01]{7}$/.test(value)) return 'invalid scheduled re-sync day mask';
  return null;
}

function buildCodecs(): CloudSettingCodec[] {
  const codecs: CloudSettingCodec[] = [
    makeCodec('talkTime', (p) => {
      const t = p.systemInfo.talkTime.trim();
      return t === '' || mssToSeconds(t) !== null
        ? valueRead(t)
        : unknownRead('unreadable talkTime');
    }),
    makeCodec('outsideLineDigit', (p) => {
      const d = p.systemInfo.dialFirst.trim();
      return d === '' || /^[0-9]$/.test(d)
        ? valueRead(d)
        : unknownRead('unreadable outsideLineDigit');
    }),
  ];

  for (const relay of [0, 1, 2] as const) {
    codecs.push(
      makeCodec(`relay${relay}Time`, (p) => decodeRelayTime(p, relay), {
        cannotHold: checkRelayTimeHold,
      }),
    );
  }

  const toneDefs: ReadonlyArray<readonly [string, 'momentary' | 'hold' | 'release' | 'hold1Hr']> = [
    ['ToneMomentary', 'momentary'],
    ['ToneHold', 'hold'],
    ['ToneRelease', 'release'],
    ['ToneHold1Hr', 'hold1Hr'],
  ];
  for (const relay of [0, 1, 2] as const) {
    for (const [suffix, prop] of toneDefs) {
      codecs.push(makeCodec(`relay${relay}${suffix}`, (p) => decodeRelayTone(p, relay, prop)));
    }
  }

  codecs.push(
    makeCodec('relayPostalSwitch', (p) => decodeRelayBitmask(p, 'postal'), {
      equals: low3BitsEquals,
      cannotHold: (v) => checkLow3BitsHold('relayPostalSwitch', v),
    }),
    makeCodec('relayRotaryDial9', (p) => decodeRelayBitmask(p, 'rotary'), {
      equals: low3BitsEquals,
      cannotHold: (v) => checkLow3BitsHold('relayRotaryDial9', v),
    }),
  );

  for (const relay of [0, 1, 2] as const) {
    codecs.push(
      makeCodec(`relay${relay}EntryCodeRangeFrom`, (p) =>
        decodeRelayRange(p, relay, 'entryCodeFrom'),
      ),
      makeCodec(`relay${relay}EntryCodeRangeTo`, (p) => decodeRelayRange(p, relay, 'entryCodeTo')),
    );
  }

  for (let i = 1; i <= 8; i++) {
    codecs.push(
      makeCodec(
        `displayLine${i}`,
        (p) => {
          if (p.systemMessage.mode === '8 Line') return unknownRead('8 Line mode');
          const allBlank = [
            ...p.systemMessage.eightLineMessages,
            ...p.systemMessage.eightLineInstructions,
          ].every((line) => line.trim() === '');
          if (allBlank) return absentRead;
          const rawLine =
            i <= 4
              ? (p.systemMessage.eightLineMessages[i - 1] ?? '')
              : (p.systemMessage.eightLineInstructions[i - 5] ?? '');
          return valueRead(rawLine.trim());
        },
        {
          equals: (boardValue, portalValue) => boardValue.trim() === portalValue.trim(),
          cannotWrite: () => `displayLine${i} cannot be changed through DK Cloud yet`,
        },
      ),
    );
  }

  codecs.push(
    makeCodec(
      'systemMessage',
      (p) =>
        p.systemMessage.mode === 'Single Line'
          ? valueRead(p.systemMessage.singleLineMessage.trimEnd())
          : unknownRead('8 Line mode'),
      {
        cannotWrite: (v, p) => {
          if (p.systemMessage.mode !== 'Single Line') return 'portal is in 8 Line mode';
          return v.length > 48 ? 'systemMessage over 48 characters' : null;
        },
      },
    ),
    makeCodec(
      'systemInstruction',
      (p) =>
        p.systemMessage.mode === 'Single Line'
          ? valueRead(p.systemMessage.singleLineInstructions.trimEnd())
          : unknownRead('8 Line mode'),
      {
        cannotHold: (v) => (v.length > 52 ? 'systemInstruction over 52 characters' : null),
      },
    ),
  );

  for (let i = 1; i <= 32; i++) {
    codecs.push(
      makeCodec(`holiday${i}`, (p) => {
        const entry = p.holidays.holidays.find((h) => h.seq === i);
        if (!entry) return absentRead;
        const mm = entry.month.trim();
        const dd = entry.day.trim();
        if (mm === '' && dd === '') return valueRead('');
        if (!/^\d{1,2}$/.test(mm) || !/^\d{1,2}$/.test(dd)) {
          return unknownRead(`unreadable holiday${i}`);
        }
        const m = Number(mm);
        const d = Number(dd);
        if (m < 1 || m > 12 || d < 1 || d > 31) return unknownRead(`unreadable holiday${i}`);
        return valueRead(`${m}/${d}`);
      }),
    );
  }
  codecs.push(
    makeCodec(
      'holidaysForSecurity',
      (p) => valueRead(p.holidays.holidaysForSecurityLevels ? 'Yes' : 'No'),
      {
        isEmpty: boolIsEmpty,
      },
    ),
    makeCodec('facilityEnabled', (p) => valueRead(p.facilityCodes.enabled ? 'Yes' : 'No'), {
      isEmpty: boolIsEmpty,
    }),
  );

  for (let i = 1; i <= 10; i++) {
    codecs.push(
      makeCodec(`facilityCode${i}`, (p) => {
        const entry = p.facilityCodes.codes.find((c) => c.index === i);
        if (!entry) return absentRead;
        const trimmed = entry.value.trim();
        if (trimmed === '') return valueRead('');
        if (!/^\d{1,3}$/.test(trimmed) || Number(trimmed) > 255) {
          return unknownRead(`unreadable facilityCode${i}`);
        }
        return valueRead(String(Number(trimmed)));
      }),
    );
  }

  for (let i = 0; i < HOLD_OPEN_LABELS.length; i++) {
    const label = HOLD_OPEN_LABELS[i] ?? '1';
    const slotId = HOLD_OPEN_SLOT_IDS[i] ?? 1;
    const daysKey = `holdOpen${label}Days`;
    codecs.push(
      makeCodec(`holdOpen${label}Begin`, (p) => {
        const slot = decodeHoldOpenSlot(p, slotId);
        return slot ? readPortalTime12h(slot.beginTime, `holdOpen${label}Begin`) : absentRead;
      }),
      makeCodec(`holdOpen${label}End`, (p) => {
        const slot = decodeHoldOpenSlot(p, slotId);
        return slot ? readPortalTime12h(slot.endTime, `holdOpen${label}End`) : absentRead;
      }),
      makeCodec(
        daysKey,
        (p) => {
          const slot = decodeHoldOpenSlot(p, slotId);
          return slot ? valueRead(portalDaysToDayMask(slot.days)) : absentRead;
        },
        {
          equals: dayMaskEquals,
          cannotHold: (v, s) => checkDayMaskHold(daysKey, v, s),
        },
      ),
    );
  }

  for (let relay = 0; relay <= 18; relay++) {
    codecs.push(
      makeCodec(`holdOpenRelay${relay}`, (p) => {
        if (p.holdOpen.length === 0) return absentRead;
        return valueRead(
          HOLD_OPEN_SLOT_IDS.map((slotId) => {
            const slot = decodeHoldOpenSlot(p, slotId);
            return slot?.relays[relay] === true ? '1' : '0';
          }).join(''),
        );
      }),
    );
  }

  for (let i = 1; i <= 8; i++) {
    codecs.push(
      makeCodec(`elevator${i}Elevators`, (p) => {
        const ref = p.elevatorReferences.find((r) => r.index === i);
        return ref ? decodeSparseBits(ref.elevators, 8, 1) : absentRead;
      }),
      makeCodec(
        `elevator${i}Time`,
        (p) => {
          const ref = p.elevatorReferences.find((r) => r.index === i);
          if (!ref) return absentRead;
          const secs = mssToSeconds(ref.text);
          return secs === null ? unknownRead(`unreadable elevator${i}Time`) : valueRead(secs);
        },
        { cannotHold: checkElevatorTimeHold },
      ),
    );
  }

  for (let relay = 0; relay <= 18; relay++) {
    codecs.push(
      makeCodec(`relay${relay}Elevators`, (p) =>
        decodeSparseBits(p.relayElevator.matrix[relay], 8, 1),
      ),
    );
  }

  for (let level = 2; level <= 30; level++) {
    for (const tz of [1, 2, 3, 4] as const) {
      const k = `sec${level}tz${tz}`;
      const secKey = `${String(level).padStart(2, '0')}:${tz}`;
      const daysKey = `${k}Days`;
      codecs.push(
        makeCodec(`${k}Begin`, (p) => {
          const cfg = p.securityLevels[secKey];
          return cfg ? readPortalTime12h(cfg.beginTime, `${k}Begin`) : absentRead;
        }),
        makeCodec(`${k}End`, (p) => {
          const cfg = p.securityLevels[secKey];
          return cfg ? readPortalTime12h(cfg.endTime, `${k}End`) : absentRead;
        }),
        makeCodec(
          daysKey,
          (p) => {
            const cfg = p.securityLevels[secKey];
            return cfg ? valueRead(portalDaysToDayMask(cfg.days)) : absentRead;
          },
          {
            equals: dayMaskEquals,
            cannotHold: (v, s) => checkDayMaskHold(daysKey, v, s),
          },
        ),
        makeCodec(`${k}Relays`, (p) => {
          const cfg = p.securityLevels[secKey];
          return cfg ? decodeSparseBits(cfg.relays, 19, 0) : absentRead;
        }),
        makeCodec(`${k}Floors`, (p) => {
          const cfg = p.securityLevels[secKey];
          if (!cfg) return absentRead;
          const floors: number[] = [];
          for (let f = 1; f <= 64; f++) {
            if (cfg.floors[f]?.enabled) floors.push(f);
          }
          return valueRead(floors.join(','));
        }),
      );
    }
  }

  codecs.push(
    makeCodec(
      'apbMode',
      (p, vocab) => readChoiceByLabel(vocab.apbMode, p.antiPassBack.mode, 'apbMode'),
      {
        cannotWrite: (v, p, _s, vocab) =>
          checkPortalLabelWrite(vocab.apbMode, p.antiPassBack.modeOptions, 'apbMode', v),
      },
    ),
    makeCodec('apbRelaysIn', (p) => decodeRelayListMap(p.antiPassBack.relaysIn)),
    makeCodec('apbRelaysOut', (p) => decodeRelayListMap(p.antiPassBack.relaysOut)),
    makeCodec(
      'apbCounterEvery',
      (p, vocab) =>
        readChoiceByLabel(
          vocab.apbCounterEvery,
          p.antiPassBack.recordFacilityCounterEvery,
          'apbCounterEvery',
        ),
      {
        cannotWrite: (v, p, _s, vocab) =>
          checkPortalLabelWrite(
            vocab.apbCounterEvery,
            p.antiPassBack.recordFacilityCounterEveryOptions,
            'apbCounterEvery',
            v,
          ),
      },
    ),
    makeCodec('apbCounterReset', (p) =>
      valueRead(p.antiPassBack.resetFacilityCounter ? p.antiPassBack.facilityCounter.trim() : ''),
    ),
    makeCodec('apbResyncAll', (p) => valueRead(p.antiPassBack.resyncAllDevices ? 'Yes' : 'No'), {
      isEmpty: boolIsEmpty,
    }),
    makeCodec('apbResyncList', (p) =>
      valueRead(
        p.antiPassBack.enableResyncList
          ? p.antiPassBack.resyncList.map((s) => s.trim()).join(',')
          : '',
      ),
    ),
    makeCodec(
      'apbScheduleEnabled',
      (p) => valueRead(p.antiPassBack.enableScheduledResyncAll ? 'Yes' : 'No'),
      { isEmpty: boolIsEmpty },
    ),
    makeCodec(
      'apbScheduleDays',
      (p) => valueRead(portalDaysToDayMask(p.antiPassBack.scheduledResyncDays)),
      { cannotHold: checkApbDayListHold },
    ),
    makeCodec('apbScheduleTime', (p) =>
      readPortalTime12h(p.antiPassBack.scheduledResyncTime, 'apbScheduleTime'),
    ),
  );

  return codecs;
}

/** Single authoritative table of every Series 30 DK Cloud setting codec. */
export const CLOUD_SETTING_CODECS: readonly CloudSettingCodec[] = Object.freeze(buildCodecs());

const CODEC_BY_KEY = new Map(CLOUD_SETTING_CODECS.map((codec) => [codec.key, codec]));

/** Projects all readable portal settings through {@link CLOUD_SETTING_CODECS}; tracks unknown keys. */
export function decodePortalSettings(
  portal: PortalContent,
  vocab: PortalVocabulary = PORTAL_LABELS,
): {
  settings: Record<string, string>;
  undecoded: string[];
} {
  const settings: Record<string, string> = {};
  const undecoded: string[] = [];
  for (const codec of CLOUD_SETTING_CODECS) {
    const read = codec.readPortal(portal, vocab);
    if (read.status === 'value') {
      settings[codec.key] = read.value;
    } else if (read.status === 'unknown') {
      undecoded.push(codec.key);
    }
  }
  return { settings, undecoded };
}

/** Convenience wrapper projecting a portal snapshot into canonical `CloudState`. */
export function projectPortalState(
  portal: PortalContent,
  options?: {
    dirDigits?: number;
    blankLevel?: string;
    baseUnassignedCards?: readonly string[];
    vocab?: PortalVocabulary;
  },
): CloudState {
  return projectPortalToCloudState(portal, {
    ...options,
    decodeSettings: decodePortalSettings,
  });
}

function usedExpansionRelays(
  settings: Readonly<Record<string, string>>,
  minRelay: number,
  maxRelay: number,
): number[] {
  const used = new Set<number>();
  for (let r = minRelay; r <= maxRelay; r++) {
    if ((settings[`holdOpenRelay${r}`] ?? '').includes('1')) used.add(r);
    if ((settings[`relay${r}Elevators`] ?? '').includes('1')) used.add(r);
  }
  for (let lvl = 2; lvl <= 30; lvl++) {
    for (const tz of [1, 2, 3, 4] as const) {
      const mask = settings[`sec${lvl}tz${tz}Relays`] ?? '';
      for (let r = minRelay; r <= maxRelay; r++) {
        if (mask[r] === '1') used.add(r);
      }
    }
  }
  for (const key of ['apbRelaysIn', 'apbRelaysOut'] as const) {
    for (const part of (settings[key] ?? '').split(',').filter(Boolean)) {
      const n = Number(part);
      if (Number.isInteger(n) && n >= minRelay && n <= maxRelay) used.add(n);
    }
  }
  return [...used].sort((a, b) => a - b);
}

/**
 * Single authoritative setting comparison distinguishing `'same'`, `'different'`, `'absent'`,
 * and `'unknown'` across blockers, conflicts, planning, replay, and post-apply checks.
 */
export function inspectSettingWithPortal(
  codec: CloudSettingCodec,
  boardValue: string,
  portal: PortalContent,
  vocab: PortalVocabulary = PORTAL_LABELS,
): PortalSettingComparison {
  const read = codec.readPortal(portal, vocab);
  if (read.status === 'unknown') return { status: 'unknown', reason: read.reason };
  if (read.status === 'absent') return { status: 'absent' };
  if (checkSparseControlPresence(codec.key, boardValue, portal) !== null) {
    return { status: 'absent' };
  }
  return codec.equals(boardValue, read.value, 'portal')
    ? { status: 'same', portalValue: read.value }
    : { status: 'different', portalValue: read.value };
}

/**
 * Compares a single board setting value against a portal projection.
 * Absent controls match ONLY blank/zero board values (and inactive 8-line text when
 * portal 8-line fields are blank or match `settings`); unknown reads and absent non-zero
 * controls/sparse bits always return `'unknown'`.
 */
export function compareSettingWithPortal(
  codec: CloudSettingCodec,
  boardValue: string,
  portal: PortalContent,
  vocab: PortalVocabulary = PORTAL_LABELS,
): FieldCompareResult {
  const cmp = inspectSettingWithPortal(codec, boardValue, portal, vocab);
  if (cmp.status === 'absent') {
    if (codec.key.startsWith('displayLine') && portal.systemMessage.mode === 'Single Line') {
      return 'same';
    }
    return codec.isEmpty(boardValue) ? 'same' : 'unknown';
  }
  return cmp.status;
}

function settingDiffersOnPortal(
  key: string,
  workingSettings: Readonly<Record<string, string>>,
  portal: PortalContent,
  vocab: PortalVocabulary = PORTAL_LABELS,
): boolean {
  const codec = CODEC_BY_KEY.get(key);
  if (!codec) return false;
  return (
    inspectSettingWithPortal(codec, workingSettings[key] ?? '', portal, vocab).status ===
    'different'
  );
}

/** Runs `cannotHold` for a single setting key against its containing settings map. */
export function cannotHoldSetting(
  key: string,
  value: string,
  settings: Readonly<Record<string, string>> = {},
): string | null {
  const codec = CODEC_BY_KEY.get(key);
  if (!codec) throw new Error(`Unknown cloud setting key: ${key}`);
  return codec.cannotHold(value, settings);
}

/** Runs `cannotWrite` for a single setting key against a target portal projection. */
export function cannotWriteSetting(
  key: string,
  value: string,
  portal: PortalContent,
  settings: Readonly<Record<string, string>> = {},
  vocab: PortalVocabulary = PORTAL_LABELS,
): string | null {
  const codec = CODEC_BY_KEY.get(key);
  if (!codec) throw new Error(`Unknown cloud setting key: ${key}`);
  return codec.cannotWrite(value, portal, settings, vocab);
}

function extraBytesEqual(a: Record<string, string>, b: Record<string, string>): boolean {
  const keysA = Object.keys(a).sort();
  const keysB = Object.keys(b).sort();
  if (keysA.length !== keysB.length) return false;
  return keysA.every((k, i) => k === keysB[i] && a[k] === b[k]);
}

function collectDuplicateCards(state: CloudState): string[] {
  const counts = new Map<string, number>();
  for (const entry of Object.values(state.entries)) {
    for (const card of entry.cards) {
      counts.set(card, (counts.get(card) ?? 0) + 1);
    }
  }
  return [...counts.entries()]
    .filter(([, count]) => count > 1)
    .map(([card]) => card)
    .sort();
}

function blankAccessDiffs(base: CloudState, working: CloudState): string[] {
  const out: string[] = [];
  const codes = [
    ...new Set([...Object.keys(base.blankAccess), ...Object.keys(working.blankAccess)]),
  ].sort();
  for (const code of codes) {
    const a = base.blankAccess[code];
    const b = working.blankAccess[code];
    if (a?.securityLevel !== b?.securityLevel || a?.elevatorRef !== b?.elevatorRef) {
      out.push(code);
    }
  }
  return out;
}

/**
 * Single person comparison across tab, fields, and card multiset. Returns differing field names.
 * On the `'board'` surface vendor `phone` and `areaCode` are compared; on `'portal'` they are omitted.
 */
export function diffDirectoryEntry(
  want: CloudDirectoryEntry | undefined,
  have: CloudDirectoryEntry | undefined,
  options?: { surface?: 'board' | 'portal' },
): string[] {
  if (!want && !have) return [];
  if (!want || !have) return ['directoryCode'];
  const fields: string[] = [];
  const checkVendorPhone = options?.surface === 'board';
  if (want.tab !== have.tab) fields.push('tab');
  if (want.name !== have.name) fields.push('name');
  if (want.tab === 'resident' && want.hidden !== have.hidden) fields.push('hidden');
  if ((want.tab === 'resident' || checkVendorPhone) && want.areaCode !== have.areaCode) {
    fields.push('areaCode');
  }
  if ((want.tab === 'resident' || checkVendorPhone) && want.phone !== have.phone) {
    fields.push('phone');
  }
  if (want.entryCode !== have.entryCode) fields.push('entryCode');
  if (want.securityLevel !== have.securityLevel) fields.push('securityLevel');
  if (want.elevatorRef !== have.elevatorRef) fields.push('elevatorRef');
  if (want.floor !== have.floor) fields.push('floor');
  if (!sameMultiset(want.cards, have.cards)) fields.push('cards');
  return fields;
}

function collectUnknownPortalFields(
  base: CloudState,
  working: CloudState,
  portal: PortalContent,
  portalState: CloudState,
  vocab: PortalVocabulary,
  skipSpecificBlockers = true,
): string[] {
  const fields = new Set<string>();
  if (
    portalState.dirDigits === null ||
    (working.dirDigits !== null && portalState.dirDigits !== working.dirDigits) ||
    (base.dirDigits !== null && portalState.dirDigits !== base.dirDigits)
  ) {
    fields.add('digitsInDirCode');
  }
  const decodedMemory = decodePortalMemoryLabel(portal.systemInfo.memory, vocab);
  if (decodedMemory === null) {
    fields.add('systemMemory');
  } else {
    for (const boardMemory of [base.settings.systemMemory, working.settings.systemMemory]) {
      if (boardMemory && !boardMemory.startsWith('? (') && boardMemory !== decodedMemory) {
        fields.add('systemMemory');
      }
    }
  }
  const portalMulti = portal.systemInfo.multipleSystems ? 'Yes' : 'No';
  for (const boardMulti of [base.settings.multipleSystems, working.settings.multipleSystems]) {
    if ((boardMulti === 'Yes' || boardMulti === 'No') && boardMulti !== portalMulti) {
      fields.add('multipleSystems');
    }
  }
  if (portalState.areaCodeMode === null) fields.add('areaCodeMode');
  if (Object.keys(portalState.blankAccess).length > 0) {
    fields.add('blankAccess');
  }
  for (const entry of Object.values(portalState.entries)) {
    if (!isValidFloor(entry.floor)) fields.add('floor');
  }
  if (portal.systemMessage.mode === '8 Line') {
    fields.add('displayLine1..8');
  }
  for (const codec of CLOUD_SETTING_CODECS) {
    const baseVal = base.settings[codec.key] ?? '';
    const workVal = working.settings[codec.key] ?? '';
    const baseCmp = inspectSettingWithPortal(codec, baseVal, portal, vocab);
    const workCmp =
      baseVal === workVal ? baseCmp : inspectSettingWithPortal(codec, workVal, portal, vocab);
    if (baseCmp.status === 'unknown' || workCmp.status === 'unknown') {
      fields.add(codec.key);
      continue;
    }
    // In Single Line mode, all-blank portal 8-line fields are treated as absent and ignored.
    if (
      codec.key.startsWith('displayLine') &&
      portal.systemMessage.mode === 'Single Line' &&
      baseCmp.status === 'absent' &&
      workCmp.status === 'absent'
    ) {
      continue;
    }
    // Edited absent controls / sparse bits are reported by cloudPortalSendBlockers as "Undo this change".
    if (skipSpecificBlockers && baseVal !== workVal && workCmp.status === 'absent') {
      continue;
    }
    if (
      (baseCmp.status === 'absent' && !codec.isEmpty(baseVal)) ||
      (workCmp.status === 'absent' && !codec.isEmpty(workVal))
    ) {
      fields.add(codec.key);
    }
  }
  return [...fields].sort();
}

function collectDirectoryBlockers(
  base: CloudState,
  working: CloudState,
  vocab: PortalVocabulary,
): SendBlocker[] {
  const out: SendBlocker[] = [];
  const dirIssue = classifyBlocker(
    base.directoryIssues.length > 0,
    working.directoryIssues.length > 0,
    () => gateBlocker('CLOUD_DIRECTORY_CONFLICT', 'blank or duplicate directory codes'),
    () =>
      editBlocker('CLOUD_DIRECTORY_CONFLICT', 'Blank or duplicate directory codes', {
        key: 'directory:issues',
        label: 'Directory codes',
        change: 'changed',
        fields: [{ field: 'Directory codes', from: 'empty', to: 'set' }],
      }),
  );
  if (dirIssue) out.push(dirIssue);

  const allBlankCodes = [
    ...new Set([...Object.keys(base.blankAccess), ...Object.keys(working.blankAccess)]),
  ].sort();
  for (const code of allBlankCodes) {
    const blocker = classifyBlocker(
      code in base.blankAccess,
      code in working.blankAccess,
      () =>
        gateBlocker('CLOUD_BLANK_ACCESS_EDIT', `non-default access settings on blank code ${code}`),
      () =>
        editBlocker('CLOUD_BLANK_ACCESS_EDIT', `Blank code ${code} access settings`, {
          key: `blank:${code}`,
          label: `Blank code ${code} access`,
          change: 'changed',
          fields: [{ field: 'Access', from: 'empty', to: 'set' }],
        }),
    );
    if (blocker) out.push(blocker);
  }

  const allCodes = [
    ...new Set([...Object.keys(base.entries), ...Object.keys(working.entries)]),
  ].sort();
  for (const code of allCodes) {
    const bEntry = base.entries[code];
    const wEntry = working.entries[code];
    const floorBlocker = classifyBlocker(
      bEntry !== undefined && !isValidFloor(bEntry.floor),
      wEntry !== undefined && !isValidFloor(wEntry.floor),
      () =>
        gateBlocker('CLOUD_FLOOR_UNSUPPORTED', `an unsupported floor on directory code ${code}`),
      () =>
        editBlocker('CLOUD_FLOOR_UNSUPPORTED', `Unsupported floor on directory code ${code}`, {
          key: `directory:${code}:floor`,
          label: `Directory code ${code} floor`,
          change: 'changed',
          fields: [{ field: 'Floor', from: bEntry?.floor ? 'set' : 'empty', to: 'set' }],
        }),
    );
    if (floorBlocker) out.push(floorBlocker);

    const vendorBlocker = classifyBlocker(
      bEntry !== undefined &&
        bEntry.tab === 'vendor' &&
        (bEntry.phone !== '' || bEntry.areaCode !== ''),
      wEntry !== undefined &&
        wEntry.tab === 'vendor' &&
        (wEntry.phone !== '' || wEntry.areaCode !== ''),
      () => gateBlocker('CLOUD_VENDOR_FIELD_UNSUPPORTED', `phone or area code on vendor ${code}`),
      () =>
        editBlocker('CLOUD_VENDOR_FIELD_UNSUPPORTED', `Phone or area code on vendor ${code}`, {
          key: `vendor:${code}:fields`,
          label: `Vendor ${code} phone or area code`,
          change: 'changed',
          fields: [
            ...(wEntry?.areaCode ? [{ field: 'Area code', from: 'empty', to: 'set' }] : []),
            ...(wEntry?.phone ? [{ field: 'Phone', from: 'empty', to: 'set' }] : []),
          ],
        }),
    );
    if (vendorBlocker) out.push(vendorBlocker);

    const baseUnset =
      bEntry !== undefined &&
      base.defaultAccess !== null &&
      !isAccessTupleRepresentable(base.defaultAccess, bEntry.securityLevel, bEntry.elevatorRef);
    const workUnset =
      wEntry !== undefined &&
      working.defaultAccess !== null &&
      !isAccessTupleRepresentable(working.defaultAccess, wEntry.securityLevel, wEntry.elevatorRef);
    const unsetBlocker = classifyBlocker(
      baseUnset,
      workUnset,
      () =>
        gateBlocker(
          'CLOUD_UNSET_ACCESS_UNSUPPORTED',
          `unset access (no security level) on ${bEntry?.tab === 'vendor' ? 'vendor' : 'resident'} ${code}`,
        ),
      () =>
        editBlocker(
          'CLOUD_UNSET_ACCESS_UNSUPPORTED',
          `Unset access (no security level) on ${wEntry?.tab === 'vendor' ? 'vendor' : 'resident'} ${code}`,
          {
            key: `directory:${code}:unset_access`,
            label: `Directory code ${code} unset access`,
            change: 'changed',
            fields: [{ field: 'Security level', from: 'set', to: 'empty' }],
          },
        ),
    );
    if (unsetBlocker) out.push(unsetBlocker);

    // While blankSecurityLevel is unset, preview-block people added, edited, or given a
    // card in the working copy with a blank level. Untouched blank-level people and card deletes
    // stay unblocked.
    if (!workUnset && vocab.blankSecurityLevel === null && wEntry?.securityLevel === '') {
      const addedBlank = !bEntry;
      const editedBlank =
        bEntry !== undefined &&
        (bEntry.tab !== wEntry.tab ||
          diffDirectoryEntry(wEntry, bEntry).some((f) => f !== 'cards') ||
          diffMultiset(bEntry.cards, wEntry.cards).toAdd.length > 0);
      const blankSaveBlocker = classifyBlocker(
        false,
        addedBlank || editedBlank,
        () => blankSecurityLevelBlocker(code),
        () =>
          blankSecurityLevelBlocker(code, {
            key: `directory:${code}:blank_security_level`,
            label: `Directory code ${code} security level`,
            change: 'changed',
            fields: [
              {
                field: 'Security level',
                from: !bEntry || bEntry.securityLevel === '' ? 'empty' : 'set',
                to: 'empty',
              },
            ],
          }),
      );
      if (blankSaveBlocker) out.push(blankSaveBlocker);
    }
  }
  return out;
}

function findWorkingZeroEntryWithBaseUnassignedCard(
  base: CloudState,
  working: CloudState,
): { tab: 'resident' | 'vendor'; directoryCode: string } | null {
  if (base.unassignedCards.length === 0) return null;
  const baseSet = new Set(base.unassignedCards.map((c) => normalizeCardNumber(c)));
  for (const [code, entry] of Object.entries(working.entries)) {
    if (!/^0+$/.test(code.trim())) continue;
    if (entry.cards.some((c) => baseSet.has(normalizeCardNumber(c)))) {
      return { tab: entry.tab, directoryCode: code };
    }
  }
  return null;
}

function collectCardBlockers(base: CloudState, working: CloudState): SendBlocker[] {
  const out: SendBlocker[] = [];
  if (findWorkingZeroEntryWithBaseUnassignedCard(base, working)) {
    out.push(portalRepairBlocker(['entry 000 with unassigned cards']));
  }
  // Full sends replace the whole board, so assigning or deleting an unassigned card in working clears this blocker.
  if (working.unassignedCards.length > 0) {
    out.push({
      source: 'dk_cloud',
      code: 'CLOUD_UNASSIGNED_CARD',
      message: formatUnassignedCardBlockerMessage(),
      ...(base.unassignedCards.length === 0
        ? {
            change: {
              key: 'cards:unassigned',
              label: 'Unassigned cards',
              change: 'changed',
              fields: [{ field: 'Unassigned cards', from: 'empty', to: 'set' }],
            },
          }
        : {}),
    });
  }

  const raw = classifyBlocker(
    base.rawCards.length > 0,
    working.rawCards.length > 0,
    () => gateBlocker('CLOUD_RAW_CARD', 'raw or mass-enabled cards'),
    () =>
      editBlocker('CLOUD_RAW_CARD', 'Raw or mass-enabled cards', {
        key: 'cards:raw',
        label: 'Raw or mass-enabled cards',
        change: 'changed',
        fields: [{ field: 'Raw cards', from: 'empty', to: 'set' }],
      }),
  );
  if (raw) out.push(raw);

  const baseDupes = collectDuplicateCards(base);
  const workDupes = collectDuplicateCards(working);
  const dupes = classifyBlocker(
    baseDupes.length > 0,
    workDupes.length > 0,
    () => gateBlocker('CLOUD_DUPLICATE_CARD', 'duplicate cards'),
    () =>
      editBlocker('CLOUD_DUPLICATE_CARD', 'Duplicate cards', {
        key: 'cards:duplicate',
        label: 'Duplicate cards',
        change: 'changed',
        fields: [{ field: 'Duplicate cards', from: 'empty', to: 'set' }],
      }),
  );
  if (dupes) out.push(dupes);
  return out;
}

/**
 * Collects sanitized dormancy and capability-mismatch notes for a DK Cloud preflight projection.
 * Reports `prefs.gateConfig.antiPassBack === 'Y'` vs `portal.systemInfo.antiPassBackEnabled === false`
 * only when portal context is present (never in `GET /send`).
 */
export function collectCloudDormancyNotes(input: {
  settings: Readonly<Record<string, string>>;
  portal: PortalContent;
  capabilities?: GateCapabilities;
  prefs?: GatePrefs | null;
}): DormantNote[] {
  const portalApb = input.portal.systemInfo.antiPassBackEnabled;
  const notes: DormantNote[] = input.capabilities
    ? collectSettingDormancyNotes({
        systemFamily: 'series30',
        settings: input.settings,
        capabilities: input.capabilities,
        prefs: input.prefs,
        portalAntiPassBackEnabled: portalApb,
      })
    : [];
  if (
    portalApb === false &&
    input.prefs?.gateConfig?.antiPassBack === 'Y' &&
    !notes.some((n) => n.scope === 'gateConfig' && n.key === 'antiPassBack')
  ) {
    notes.push({
      scope: 'gateConfig',
      code: 'PORTAL_CAPABILITY_OFF',
      key: 'antiPassBack',
      label: 'Anti-Pass Back',
      message:
        'Anti-Pass Back is enabled in gate settings, but disabled for this system in DK Cloud.',
    });
  }
  return notes;
}

function collectSettingBlockers(
  base: CloudState,
  working: CloudState,
  portal: PortalContent | null,
  vocab: PortalVocabulary,
  trackerTarget?: TrackerIntent | null,
): SendBlocker[] {
  const out: SendBlocker[] = [];
  const apbBlocker = classifyBlocker(
    base.settings.apbResyncAll === 'Yes' && (base.settings.apbResyncList ?? '') !== '',
    working.settings.apbResyncAll === 'Yes' && (working.settings.apbResyncList ?? '') !== '',
    () => gateBlocker('CLOUD_APB_EXCLUSIVE', 'both APB Re-Sync All and Re-Sync List'),
    () =>
      editBlocker('CLOUD_APB_EXCLUSIVE', 'Both APB Re-Sync All and Re-Sync List', {
        key: 'setting:apbResyncAll',
        label: 'APB Re-Sync',
        change: 'changed',
        fields: [
          {
            field: 'APB Re-Sync All',
            from: base.settings.apbResyncAll === 'Yes' ? 'set' : 'empty',
            to: working.settings.apbResyncAll === 'Yes' ? 'set' : 'empty',
          },
          {
            field: 'APB Re-Sync List',
            from: (base.settings.apbResyncList ?? '') === '' ? 'empty' : 'set',
            to: (working.settings.apbResyncList ?? '') === '' ? 'empty' : 'set',
          },
        ],
      }),
  );
  if (apbBlocker) out.push(apbBlocker);

  if (portal && !portal.systemInfo.antiPassBackEnabled) {
    const baseDiffApb = new Set<string>();
    const workDiffApb: string[] = [];
    for (const key of APB_SETTING_KEYS) {
      const codec = CODEC_BY_KEY.get(key);
      if (!codec) continue;
      if (
        inspectSettingWithPortal(codec, base.settings[key] ?? '', portal, vocab).status ===
        'different'
      ) {
        baseDiffApb.add(key);
      }
      if (
        inspectSettingWithPortal(codec, working.settings[key] ?? '', portal, vocab).status ===
        'different'
      ) {
        workDiffApb.push(key);
      }
    }
    if (workDiffApb.length > 0) {
      const label = workDiffApb.join(', ');
      const firstKey = workDiffApb[0] ?? 'apbMode';
      const apbOffBlocker = classifyBlocker(
        workDiffApb.some((k) => baseDiffApb.has(k)),
        true,
        () =>
          gateBlocker(
            'SEND_UNSUPPORTED_DK_CLOUD',
            `${label} (Anti-Pass Back is disabled in DK Cloud)`,
            'Enable Anti-Pass Back in DK Cloud, or disable DK Cloud and send directly.',
          ),
        () => ({
          source: 'dk_cloud',
          code: 'SEND_UNSUPPORTED_DK_CLOUD',
          change: settingChange(
            firstKey,
            base.settings[firstKey] ?? '',
            working.settings[firstKey] ?? '',
          ),
          message: `${label} can't be changed because Anti-Pass Back is disabled in DK Cloud. Undo this change to send the rest.`,
        }),
      );
      if (apbOffBlocker) out.push(apbOffBlocker);
    }
  }

  for (const codec of CLOUD_SETTING_CODECS) {
    const from = base.settings[codec.key] ?? '';
    const to = working.settings[codec.key] ?? '';
    if (
      from !== to &&
      DAY_MASK_PAIR.has(codec.key) &&
      isUnsetOrNoneDays(from) &&
      isUnsetOrNoneDays(to)
    ) {
      out.push(
        editBlocker('SEND_UNSUPPORTED_DK_CLOUD', codec.key, settingChange(codec.key, from, to)),
      );
      continue;
    }
    if (from !== to && codec.key === 'systemMessage' && to.length > 27) {
      out.push(
        editBlocker(
          'SEND_UNSUPPORTED_DK_CLOUD',
          'systemMessage over 27 characters',
          settingChange(codec.key, from, to),
        ),
      );
      continue;
    }
    if (from !== to && codec.key.startsWith('displayLine')) {
      if (!portal || inspectSettingWithPortal(codec, to, portal, vocab).status !== 'different') {
        out.push(
          editBlocker('SEND_UNSUPPORTED_DK_CLOUD', codec.key, settingChange(codec.key, from, to)),
        );
      }
      continue;
    }
    const baseHoldErr = cannotHoldSetting(codec.key, from, base.settings);
    const workHoldErr = cannotHoldSetting(codec.key, to, working.settings);
    const holdBlocker = classifyBlocker(
      baseHoldErr !== null,
      workHoldErr !== null,
      () => gateBlocker('SEND_UNSUPPORTED_DK_CLOUD', baseHoldErr ?? codec.key),
      () =>
        editBlocker(
          'SEND_UNSUPPORTED_DK_CLOUD',
          workHoldErr ?? codec.key,
          settingChange(codec.key, from, to),
        ),
    );
    if (holdBlocker) out.push(holdBlocker);

    if (portal && from !== to) {
      const baseCmp = inspectSettingWithPortal(codec, from, portal, vocab);
      const workCmp = inspectSettingWithPortal(codec, to, portal, vocab);
      const absentBlocker = classifyBlocker(
        baseCmp.status === 'absent' && !codec.isEmpty(from),
        workCmp.status === 'absent',
        () => gateBlocker('SEND_UNSUPPORTED_DK_CLOUD', `${codec.key} (absent on DK Cloud)`),
        () => absentEditBlocker(codec.key, settingChange(codec.key, from, to)),
      );
      if (absentBlocker) out.push(absentBlocker);
    }
  }
  // Evaluate expansion relays 3–10 (Tracker 2) and 11–18 (Tracker 1)
  // independently per range, checking base first even when prevTracker is null (no-portal preview).
  const prevTracker = portal ? portalTrackerOf(portal) : base.tracker;
  const rawEffectiveTracker =
    trackerTarget !== undefined ? trackerTarget : (working.tracker ?? prevTracker);
  const effectiveTracker = rawEffectiveTracker ? canonicalTrackerIntent(rawEffectiveTracker) : null;
  const noVerifiedTracker = base.tracker === null;
  if (effectiveTracker !== null) {
    if (portal && portal.systemInfo.trackerEnabled && effectiveTracker.enabled) {
      const childChecks: ReadonlyArray<{
        label: string;
        available: boolean;
        current: boolean;
        target: boolean;
      }> = [
        {
          label: 'Tracker 1',
          available: portal.relaysConfig.tracker1Available,
          current: portal.relaysConfig.tracker1Enabled,
          target: effectiveTracker.tracker1,
        },
        {
          label: 'Tracker 2',
          available: portal.relaysConfig.tracker2Available,
          current: portal.relaysConfig.tracker2Enabled,
          target: effectiveTracker.tracker2,
        },
      ];
      for (const child of childChecks) {
        if (child.current !== child.target && !child.available) {
          out.push({
            source: 'dk_cloud',
            code: 'SEND_UNSUPPORTED_DK_CLOUD',
            message: `${child.label} can't be changed because its switch isn't available in DK Cloud. Disable DK Cloud and send directly.`,
          });
        }
      }
    }
    const trackerRanges: ReadonlyArray<{
      min: number;
      max: number;
      board: 'tracker2' | 'tracker1';
      boardLabel: string;
      prevOn: boolean;
      targetOn: boolean;
    }> = [
      {
        min: 3,
        max: 10,
        board: 'tracker2',
        boardLabel: 'Tracker 2',
        prevOn: prevTracker !== null && prevTracker.enabled && prevTracker.tracker2,
        targetOn: effectiveTracker.enabled && effectiveTracker.tracker2,
      },
      {
        min: 11,
        max: 18,
        board: 'tracker1',
        boardLabel: 'Tracker 1',
        prevOn: prevTracker !== null && prevTracker.enabled && prevTracker.tracker1,
        targetOn: effectiveTracker.enabled && effectiveTracker.tracker1,
      },
    ];
    for (const range of trackerRanges) {
      const baseUsed = usedExpansionRelays(base.settings, range.min, range.max);
      const workUsed = usedExpansionRelays(working.settings, range.min, range.max);
      const baseBad =
        !range.targetOn && baseUsed.length > 0 && (prevTracker === null || !range.prevOn);
      const workBad = !range.targetOn && workUsed.length > 0;
      const blocker = classifyBlocker(
        baseBad,
        workBad,
        () =>
          gateBlocker(
            'SEND_UNSUPPORTED_DK_CLOUD',
            `${range.boardLabel} relays while ${range.boardLabel} is off`,
            noVerifiedTracker
              ? 'Turn Tracker on, or disable DK Cloud and send directly.'
              : undefined,
          ),
        () => {
          if (range.prevOn && !range.targetOn) {
            return editBlocker(
              'SEND_UNSUPPORTED_DK_CLOUD',
              `Turning ${range.boardLabel} off while its relays are in use`,
              {
                key: `setting:${range.board}`,
                label: range.boardLabel,
                change: 'changed',
                fields: [
                  { field: range.boardLabel, from: 'set', to: 'empty', fieldKey: range.board },
                ],
              },
            );
          }
          return editBlocker(
            'SEND_UNSUPPORTED_DK_CLOUD',
            `${range.boardLabel} relays while ${range.boardLabel} is off`,
            {
              key: `setting:relays_${range.min}_${range.max}`,
              label: 'Expansion relays',
              change: 'changed',
              fields: [{ field: 'Relays', from: 'empty', to: 'set' }],
            },
          );
        },
      );
      if (blocker) out.push(blocker);
    }
  }
  return out;
}

/**
 * Evaluates all edit-level and gate-level DK Cloud send blockers against a live portal
 * projection (excluding generic `repair_in_portal` unknown fields). Call before
 * `checkPortalConflicts` so specific operator messages are never masked.
 */
export function cloudPortalSendBlockers(
  base: CloudState,
  working: CloudState,
  portal: PortalContent | null,
  vocab: PortalVocabulary = PORTAL_LABELS,
  trackerTarget?: TrackerIntent | null,
): SendBlocker[] {
  const out: SendBlocker[] = [];
  if (hasUnverifiedApbLabels(vocab)) {
    out.push(apbLabelsBlocker());
  }
  if (vocab.blankSecurityLevel !== null && !hasValidBlankSecurityLevel(vocab)) {
    out.push(invalidBlankSecurityLevelBlocker());
  }
  if (!extraBytesEqual(base.extra, working.extra)) {
    out.push(
      editBlocker('CLOUD_EXTRA_BYTES_CHANGED', 'Undecoded header bytes', {
        key: 'extra',
        label: 'Undecoded header bytes',
        change: 'changed',
        fields: [{ field: 'Header bytes', from: 'empty', to: 'set' }],
      }),
    );
  }
  if (base.dirDigits !== working.dirDigits) {
    out.push(
      editBlocker('CLOUD_DIR_DIGITS_UNSUPPORTED', 'Directory code digits', {
        key: 'setting:dirDigits',
        label: 'Directory code digits',
        change: 'changed',
        fields: [
          {
            field: 'Directory code digits',
            from: base.dirDigits === null ? 'empty' : 'set',
            to: working.dirDigits === null ? 'empty' : 'set',
            fieldKey: 'dirDigits',
          },
        ],
      }),
    );
  }
  if (portal) {
    const portalDupes = collectLiveCardNotes(
      portal,
      portalDirDigits(portal, working.dirDigits),
    ).duplicateOwners;
    if (portalDupes.length > 0) {
      out.push(portalRepairBlocker(['duplicate cards']));
    }
    const zeroRow = classifyPortalZeroRow(portal, base.unassignedCards, {
      baseEntries: base.entries,
      workingEntries: working.entries,
    });
    if (zeroRow.kind === 'ambiguous') {
      out.push(portalRepairBlocker(['entry 000 with unassigned cards']));
    }
    if (collectNonWritableDisplayLineDiffs(working, portal, vocab).length > 0) {
      out.push(displayLineWebsiteBlocker());
    }
    const baseLabel = base.areaCodeMode !== null ? vocab.areaCodes[base.areaCodeMode] : null;
    const workLabel = working.areaCodeMode !== null ? vocab.areaCodes[working.areaCodeMode] : null;
    const baseAreaBad =
      baseLabel !== null && !portal.systemInfo.areaCodesOptions.includes(baseLabel);
    const workAreaBad =
      workLabel !== null && !portal.systemInfo.areaCodesOptions.includes(workLabel);
    const areaBlocker = classifyBlocker(
      baseAreaBad,
      workAreaBad,
      () => gateBlocker('SEND_UNSUPPORTED_DK_CLOUD', 'areaCodeMode'),
      () =>
        absentEditBlocker('areaCodeMode', {
          key: 'setting:areaCodeMode',
          label: 'Area code mode',
          change: 'changed',
          fields: [
            {
              field: 'Area code mode',
              from: base.areaCodeMode === null ? 'empty' : 'set',
              to: working.areaCodeMode === null ? 'empty' : 'set',
              fieldKey: 'areaCodeMode',
            },
          ],
        }),
    );
    if (areaBlocker) out.push(areaBlocker);
  }
  out.push(
    ...collectDirectoryBlockers(base, working, vocab),
    ...collectCardBlockers(base, working),
    ...collectSettingBlockers(base, working, portal, vocab, trackerTarget),
  );
  return out;
}

/**
 * Evaluates every DK Cloud fail-closed refusal rule across base state, working state,
 * optional preflight portal projection, and injected portal vocabulary.
 */
export function cloudSendBlockers(
  base: CloudState,
  working: CloudState,
  portal: PortalContent | null = null,
  vocab: PortalVocabulary = PORTAL_LABELS,
  trackerTarget?: TrackerIntent | null,
): SendBlocker[] {
  const out = cloudPortalSendBlockers(base, working, portal, vocab, trackerTarget);
  if (portal) {
    const portalState = projectPortalState(portal, {
      dirDigits: working.dirDigits ?? undefined,
      blankLevel: working.defaultAccess?.securityLevel,
      baseUnassignedCards: base.unassignedCards,
      vocab,
    });
    const unknowns = collectUnknownPortalFields(base, working, portal, portalState, vocab);
    if (unknowns.length > 0) {
      out.push(portalRepairBlocker(unknowns));
    }
  }
  return out;
}

function toResidentBeforeState(row: Resident): ResidentBeforeState {
  return {
    fields: {
      name: row.name,
      hide: row.hide,
      areaCode: row.areaCode,
      phone: row.phone,
      directoryCode: row.directoryCode,
      entryCode: row.entryCode,
      securityLevel: row.securityLevel,
      floor: row.floor,
      elevatorRefno: row.elevatorRefno,
      notes: row.notes,
    },
    cards: structuredClone(row.cards),
  };
}

function toVendorBeforeState(row: Vendor): VendorBeforeState {
  return {
    fields: {
      name: row.name,
      directoryCode: row.directoryCode,
      entryCode: row.entryCode,
      securityLevel: row.securityLevel,
      floor: row.floor,
      elevatorRefno: row.elevatorRefno,
      notes: row.notes,
    },
    cards: structuredClone(row.cards),
  };
}

function encodeSecurityLevelForPortal(level: string, vocab: PortalVocabulary): string {
  if (level === '') return vocab.blankSecurityLevel ?? '';
  return level.padStart(2, '0');
}

function toStagedResidentInput(
  entry: CloudDirectoryEntry,
  vocab: PortalVocabulary,
  options?: { notes?: string; includeDirectoryCode?: boolean; includeFloor?: boolean },
): StagedResidentInput {
  return {
    name: entry.name,
    hide: entry.hidden,
    areaCode: entry.areaCode,
    phone: formatPortalPhone(entry.phone),
    ...(options?.includeDirectoryCode !== false ? { directoryCode: entry.directoryCode } : {}),
    entryCode: entry.entryCode,
    securityLevel: encodeSecurityLevelForPortal(entry.securityLevel, vocab),
    ...(options?.includeFloor !== false ? { floor: entry.floor } : {}),
    elevatorRefno: entry.elevatorRef,
    ...(options?.notes !== undefined ? { notes: options.notes } : {}),
  };
}

function toStagedVendorInput(
  entry: CloudDirectoryEntry,
  vocab: PortalVocabulary,
  options?: { notes?: string; includeDirectoryCode?: boolean; includeFloor?: boolean },
): StagedVendorInput {
  return {
    name: entry.name,
    ...(options?.includeDirectoryCode !== false ? { directoryCode: entry.directoryCode } : {}),
    entryCode: entry.entryCode,
    securityLevel: encodeSecurityLevelForPortal(entry.securityLevel, vocab),
    ...(options?.includeFloor !== false ? { floor: entry.floor } : {}),
    elevatorRefno: entry.elevatorRef,
    ...(options?.notes !== undefined ? { notes: options.notes } : {}),
  };
}

function indexPortalRows<T extends { directoryCode: string }>(
  rows: readonly T[],
  dirDigits: number,
): Map<string, T> {
  const map = new Map<string, T>();
  for (const row of rows) {
    const key = normalizeDirectoryCode(row.directoryCode, dirDigits);
    if (key === '') continue;
    map.set(key, row);
  }
  return map;
}

/** Identifies an owner whose device notes must be fetched from the sidecar. */
export interface OwnerCardTarget {
  tab: 'resident' | 'vendor';
  directoryCode: string;
}

/** Fetched per-owner card list with device notes to merge into a projection. */
export interface OwnerCardNotes extends OwnerCardTarget {
  cards: PortalCard[];
}

/**
 * Returns the deduplicated, stably ordered owners whose card notes must be fetched in preflight:
 * owners whose cards the plan deletes or moves (`delete_device`, or owner delete with cards).
 * For post-apply reads, call {@link ownersWithKnownCardNotes} on {@link expectedPortalAfter}.
 */
export function ownersNeedingCardNotes(
  steps: readonly CloudStep[],
  dirDigits = 3,
  owners?: readonly PlannedOwnerBefore[],
): OwnerCardTarget[] {
  const keyOf = (tab: 'resident' | 'vendor', code: string) =>
    `${tab}:${normalizeDirectoryCode(code, dirDigits)}`;
  const seen = new Map<string, OwnerCardTarget>();
  const add = (tab: 'resident' | 'vendor', directoryCode: string) => {
    const key = keyOf(tab, directoryCode);
    if (!seen.has(key)) seen.set(key, { tab, directoryCode });
  };
  const ownerCardCount = new Map<string, number>();
  for (const o of owners ?? []) {
    ownerCardCount.set(keyOf(o.tab, o.directoryCode), o.before.cards.length);
  }
  for (const step of steps) {
    if (step.kind === 'delete_device') {
      add(step.tab, step.directoryCode);
    } else if (step.kind === 'delete_resident') {
      const count = ownerCardCount.get(keyOf('resident', step.directoryCode));
      if (count === undefined || count > 0) add('resident', step.directoryCode);
    } else if (step.kind === 'delete_vendor') {
      const count = ownerCardCount.get(keyOf('vendor', step.directoryCode));
      if (count === undefined || count > 0) add('vendor', step.directoryCode);
    }
  }
  return [...seen.values()].sort(
    (a, b) => a.tab.localeCompare(b.tab) || a.directoryCode.localeCompare(b.directoryCode),
  );
}

/**
 * Returns every owner in `expectedPortal` that has at least one card with a known (non-null)
 * expected note, stably sorted by tab then directory code.
 */
export function ownersWithKnownCardNotes(expectedPortal: PortalContent): OwnerCardTarget[] {
  const out: OwnerCardTarget[] = [];
  for (const r of expectedPortal.residents) {
    if (r.cards.some((c) => c.notes !== null)) {
      out.push({ tab: 'resident', directoryCode: r.directoryCode });
    }
  }
  for (const v of expectedPortal.vendors) {
    if (v.cards.some((c) => c.notes !== null)) {
      out.push({ tab: 'vendor', directoryCode: v.directoryCode });
    }
  }
  return out.sort(
    (a, b) => a.tab.localeCompare(b.tab) || a.directoryCode.localeCompare(b.directoryCode),
  );
}

/**
 * Returns a copy of `portal` with fetched per-owner card notes merged in.
 * Matches owners by normalized directory code; if an owner is missing or its card device
 * multiset differs from the projection, returns a conflict instead of merging.
 */
export function mergeCardNotes(
  portal: PortalContent,
  owners: readonly OwnerCardNotes[],
): { portal: PortalContent; conflict: CloudConflictItem | null } {
  const dirDigits = portalDirDigits(portal);
  const next = structuredClone(portal);
  for (const owner of owners) {
    const targetNorm = normalizeDirectoryCode(owner.directoryCode, dirDigits);
    const row =
      owner.tab === 'resident'
        ? next.residents.find(
            (r) => normalizeDirectoryCode(r.directoryCode, dirDigits) === targetNorm,
          )
        : next.vendors.find(
            (v) => normalizeDirectoryCode(v.directoryCode, dirDigits) === targetNorm,
          );
    if (!row) {
      return {
        portal,
        conflict: {
          kind: owner.tab,
          directoryCode: owner.directoryCode,
          fields: ['directoryCode'],
        },
      };
    }
    const rowDevices = row.cards.map((c) => normalizeCardNumber(c.device)).sort();
    const fetchedDevices = owner.cards.map((c) => normalizeCardNumber(c.device)).sort();
    if (
      rowDevices.length !== fetchedDevices.length ||
      rowDevices.some((d, i) => d !== fetchedDevices[i])
    ) {
      return {
        portal,
        conflict: { kind: owner.tab, directoryCode: owner.directoryCode, fields: ['cards'] },
      };
    }
    const notesByDevice = new Map<string, Array<string | null>>();
    for (const card of owner.cards) {
      const key = normalizeCardNumber(card.device);
      const list = notesByDevice.get(key) ?? [];
      list.push(card.notes);
      notesByDevice.set(key, list);
    }
    row.cards = row.cards.map((card) => {
      const list = notesByDevice.get(normalizeCardNumber(card.device));
      const fetchedNote = list && list.length > 0 ? (list.shift() ?? null) : null;
      return { device: card.device, notes: fetchedNote };
    });
  }
  return { portal: next, conflict: null };
}

/**
 * Merges live portal owner and card notes with notes carried from the previous unfinished
 * operation. Live non-null values always win (including empty live notes); `null`
 * ("not read") card notes are ignored so they neither overwrite nor erase carried notes.
 */
export function carryNotes(live: PortalContent, previous: CarriedNotes | null): CarriedNotes {
  const dirDigits = portalDirDigits(live);
  const liveOwners = new Set<string>();
  const liveDevices = new Set<string>();
  const owners: Record<string, string> = {};
  const devices: Record<string, string> = {};

  for (const row of [...live.residents, ...live.vendors]) {
    const code = normalizeDirectoryCode(row.directoryCode, dirDigits);
    if (code !== '') {
      liveOwners.add(code);
      if (row.notes !== '') owners[code] = row.notes;
    }
  }
  const liveCardNotes = collectLiveCardNotes(live, dirDigits).notes;
  for (const [cardNum, note] of liveCardNotes) {
    if (note === null) continue;
    liveDevices.add(cardNum);
    if (note !== '') devices[cardNum] = note;
  }
  for (const [code, note] of Object.entries(previous?.owners ?? {})) {
    if (!liveOwners.has(code) && note !== '') owners[code] = note;
  }
  for (const [cardNum, note] of Object.entries(previous?.devices ?? {})) {
    if (!liveDevices.has(cardNum) && note !== '') devices[cardNum] = note;
  }
  return { owners, devices };
}

function noteForAddedCard(
  cardNum: string,
  liveCardNotes: ReadonlyMap<string, string | null>,
  carriedNotes?: CarriedNotes | null,
): string | undefined {
  const liveNote = liveCardNotes.get(cardNum);
  if (liveNote !== undefined && liveNote !== null) {
    return liveNote !== '' ? liveNote : undefined;
  }
  const carried = carriedNotes?.devices[cardNum];
  return carried !== undefined && carried !== '' ? carried : undefined;
}

function planOwnerAdd(
  want: CloudDirectoryEntry,
  notes: string | undefined,
  liveCardNotes: ReadonlyMap<string, string | null>,
  carriedNotes: CarriedNotes | null | undefined,
  vocab: PortalVocabulary,
  nextId: (prefix: string) => string,
  ownerAdds: CloudStep[],
  deviceAdds: CloudStep[],
): void {
  const cleanNotes = notes !== undefined && notes !== '' ? notes : undefined;
  if (want.tab === 'resident') {
    ownerAdds.push({
      stepId: nextId('add_res'),
      kind: 'add_resident',
      data: toStagedResidentInput(want, vocab, { notes: cleanNotes, includeDirectoryCode: true }),
    });
  } else {
    ownerAdds.push({
      stepId: nextId('add_ven'),
      kind: 'add_vendor',
      data: toStagedVendorInput(want, vocab, { notes: cleanNotes, includeDirectoryCode: true }),
    });
  }
  for (const card of want.cards) {
    const cardNote = noteForAddedCard(card, liveCardNotes, carriedNotes);
    deviceAdds.push({
      stepId: nextId('add_dev'),
      kind: 'add_device',
      tab: want.tab,
      directoryCode: want.directoryCode,
      data: { device: card, ...(cardNote !== undefined ? { notes: cardNote } : {}) },
    });
  }
}

function buildDirectorySteps(
  working: CloudState,
  portalState: CloudState,
  portal: PortalContent,
  vocab: PortalVocabulary,
  nextId: (prefix: string) => string,
  carriedNotes?: CarriedNotes | null,
  zeroRow: ZeroRowClassification = { kind: 'none' },
): {
  owners: PlannedOwnerBefore[];
  deviceDeletes: CloudStep[];
  ownerDeletes: CloudStep[];
  ownerAdds: CloudStep[];
  deviceAdds: CloudStep[];
  ownerUpdates: CloudStep[];
} {
  const padWidth = portalDirDigits(portal, working.dirDigits);
  const portalResidents = indexPortalRows(portal.residents, padWidth);
  const portalVendors = indexPortalRows(portal.vendors, padWidth);
  const liveCardNotes = collectLiveCardNotes(portal, padWidth).notes;
  const ownersByKey = new Map<string, PlannedOwnerBefore>();
  const recordResidentBefore = (row: Resident): void => {
    const key = `resident:${normalizeDirectoryCode(row.directoryCode, padWidth)}`;
    if (!ownersByKey.has(key)) {
      ownersByKey.set(key, {
        tab: 'resident',
        directoryCode: row.directoryCode,
        before: toResidentBeforeState(row),
      });
    }
  };
  const recordVendorBefore = (row: Vendor): void => {
    const key = `vendor:${normalizeDirectoryCode(row.directoryCode, padWidth)}`;
    if (!ownersByKey.has(key)) {
      ownersByKey.set(key, {
        tab: 'vendor',
        directoryCode: row.directoryCode,
        before: toVendorBeforeState(row),
      });
    }
  };
  const recordOwnerBefore = (tab: 'resident' | 'vendor', code: string): void => {
    if (tab === 'resident') {
      const row = portalResidents.get(code);
      if (row) recordResidentBefore(row);
    } else {
      const row = portalVendors.get(code);
      if (row) recordVendorBefore(row);
    }
  };
  const deviceDeletes: CloudStep[] = [];
  const ownerDeletes: CloudStep[] = [];
  const ownerAdds: CloudStep[] = [];
  const deviceAdds: CloudStep[] = [];
  const ownerUpdates: CloudStep[] = [];

  const planZeroPlaceholderRemoval = (): void => {
    if (zeroRow.kind !== 'placeholder') return;
    const resRow =
      zeroRow.tab === 'resident'
        ? portal.residents.find((r) => r.directoryCode === zeroRow.rawCode)
        : undefined;
    const venRow =
      zeroRow.tab === 'vendor'
        ? portal.vendors.find((v) => v.directoryCode === zeroRow.rawCode)
        : undefined;
    if (resRow) {
      recordResidentBefore(resRow);
    } else if (venRow) {
      recordVendorBefore(venRow);
    } else {
      return;
    }
    ownerDeletes.push({
      stepId: nextId(zeroRow.tab === 'resident' ? 'del_res' : 'del_ven'),
      kind: zeroRow.tab === 'resident' ? 'delete_resident' : 'delete_vendor',
      directoryCode: zeroRow.rawCode,
    });
  };
  planZeroPlaceholderRemoval();

  const allCodes = [
    ...new Set([...Object.keys(portalState.entries), ...Object.keys(working.entries)]),
  ].sort();

  for (const code of allCodes) {
    const have = portalState.entries[code];
    const want = working.entries[code];
    const rawRow = have?.tab === 'vendor' ? portalVendors.get(code) : portalResidents.get(code);

    // Treat a blank portal row with default/unset access as equivalent to an absent board entry.
    if (have && !want && isBlankDirectoryEntry(have) && !(code in portalState.blankAccess)) {
      continue;
    }

    // Delete or tab switch (Resident <-> Vendor): delete using exact portal code, carry notes into add.
    if (have && (!want || have.tab !== want.tab)) {
      recordOwnerBefore(have.tab, code);
      if (have.tab === 'resident') {
        const resRow = portalResidents.get(code);
        if (resRow) {
          ownerDeletes.push({
            stepId: nextId('del_res'),
            kind: 'delete_resident',
            directoryCode: resRow.directoryCode,
          });
        }
      } else {
        const venRow = portalVendors.get(code);
        if (venRow) {
          ownerDeletes.push({
            stepId: nextId('del_ven'),
            kind: 'delete_vendor',
            directoryCode: venRow.directoryCode,
          });
        }
      }
      if (want) {
        planOwnerAdd(
          want,
          rawRow?.notes,
          liveCardNotes,
          carriedNotes,
          vocab,
          nextId,
          ownerAdds,
          deviceAdds,
        );
      }
      continue;
    }

    if (!have && want) {
      planOwnerAdd(
        want,
        carriedNotes?.owners[code],
        liveCardNotes,
        carriedNotes,
        vocab,
        nextId,
        ownerAdds,
        deviceAdds,
      );
      continue;
    }

    if (!have || !want || !rawRow) continue;

    // In-place card multiset diff addressed by rawRow.directoryCode.
    const rawCode = rawRow.directoryCode;
    const runningCards: PortalCard[] = structuredClone(rawRow.cards);
    const cardDiff = diffMultiset(
      runningCards.map((c) => normalizeCardNumber(c.device)),
      want.cards,
    );
    if (cardDiff.toRemove.length > 0 || cardDiff.toAdd.length > 0) {
      recordOwnerBefore(want.tab, code);
    }
    for (const removedNorm of cardDiff.toRemove) {
      const idx = runningCards.findIndex((c) => normalizeCardNumber(c.device) === removedNorm);
      const removedRaw = idx >= 0 ? (runningCards[idx]?.device ?? removedNorm) : removedNorm;
      deviceDeletes.push({
        stepId: nextId('del_dev'),
        kind: 'delete_device',
        tab: want.tab,
        directoryCode: rawCode,
        device: removedRaw,
      });
      if (idx >= 0) runningCards.splice(idx, 1);
    }
    for (const added of cardDiff.toAdd) {
      const cardNote = noteForAddedCard(added, liveCardNotes, carriedNotes);
      deviceAdds.push({
        stepId: nextId('add_dev'),
        kind: 'add_device',
        tab: want.tab,
        directoryCode: rawCode,
        data: { device: added, ...(cardNote !== undefined ? { notes: cardNote } : {}) },
      });
      runningCards.push({ device: added, notes: cardNote ?? '' });
    }

    // Card-only changes never rewrite the owner's scalar form, except when adding a card:
    // adding a card saves the entire owner form with whatever raw level the portal holds,
    // so write the configured blank-level label first whenever raw portal text differs.
    const scalarChanged = diffDirectoryEntry(want, have).some((f) => f !== 'cards');
    const blankCardSaveNeedsOwnerUpdate =
      cardDiff.toAdd.length > 0 &&
      want.securityLevel === '' &&
      hasValidBlankSecurityLevel(vocab) &&
      rawRow.securityLevel !== encodeSecurityLevelForPortal('', vocab);
    if (scalarChanged || blankCardSaveNeedsOwnerUpdate) {
      const includeFloor = want.floor !== have.floor;
      recordOwnerBefore(want.tab, code);
      if (want.tab === 'resident') {
        const resRow = portalResidents.get(code);
        if (resRow) {
          ownerUpdates.push({
            stepId: nextId('upd_res'),
            kind: 'update_resident',
            directoryCode: resRow.directoryCode,
            data: toStagedResidentInput(want, vocab, {
              includeDirectoryCode: false,
              includeFloor,
            }),
          });
        }
      } else {
        const venRow = portalVendors.get(code);
        if (venRow) {
          ownerUpdates.push({
            stepId: nextId('upd_ven'),
            kind: 'update_vendor',
            directoryCode: venRow.directoryCode,
            data: toStagedVendorInput(want, vocab, {
              includeDirectoryCode: false,
              includeFloor,
            }),
          });
        }
      }
    }
  }

  return {
    owners: [...ownersByKey.values()],
    deviceDeletes,
    ownerDeletes,
    ownerAdds,
    deviceAdds,
    ownerUpdates,
  };
}

function buildSysInfoPatch(
  working: CloudState,
  portal: PortalContent,
  portalState: CloudState,
  vocab: PortalVocabulary,
): SystemInfoUpdate | null {
  const patch: SystemInfoUpdate = {};
  let changed = false;

  const setIfDiff = (key: string, apply: (value: string) => void): void => {
    if (settingDiffersOnPortal(key, working.settings, portal, vocab)) {
      apply(working.settings[key] ?? '');
      changed = true;
    }
  };

  setIfDiff('talkTime', (v) => {
    patch.talkTime = v;
  });
  setIfDiff('outsideLineDigit', (v) => {
    patch.dialFirst = v;
  });
  if (working.areaCodeMode !== null && working.areaCodeMode !== portalState.areaCodeMode) {
    patch.areaCodes = vocab.areaCodes[working.areaCodeMode];
    changed = true;
  }

  const relayPatches: Array<Partial<RelayToneConfig> & { relayIndex: 0 | 1 | 2 }> = [];
  for (const relay of [0, 1, 2] as const) {
    const rPatch: Partial<RelayToneConfig> & { relayIndex: 0 | 1 | 2 } = { relayIndex: relay };
    let rChanged = false;
    for (const [suffix, prop] of [
      ['ToneMomentary', 'momentary'],
      ['ToneHold', 'hold'],
      ['ToneRelease', 'release'],
      ['ToneHold1Hr', 'hold1Hr'],
    ] as const) {
      setIfDiff(`relay${relay}${suffix}`, (v) => {
        rPatch[prop] = v;
        rChanged = true;
      });
    }
    setIfDiff('relayPostalSwitch', (v) => {
      const bit = v[relay] === '1';
      if (portal.systemInfo.relays.find((r) => r.relayIndex === relay)?.postal !== bit) {
        rPatch.postal = bit;
        rChanged = true;
      }
    });
    setIfDiff('relayRotaryDial9', (v) => {
      const bit = v[relay] === '1';
      if (portal.systemInfo.relays.find((r) => r.relayIndex === relay)?.rotary !== bit) {
        rPatch.rotary = bit;
        rChanged = true;
      }
    });
    setIfDiff(`relay${relay}EntryCodeRangeFrom`, (v) => {
      rPatch.entryCodeFrom = v;
      rChanged = true;
    });
    setIfDiff(`relay${relay}EntryCodeRangeTo`, (v) => {
      rPatch.entryCodeTo = v;
      rChanged = true;
    });
    if (rChanged) relayPatches.push(rPatch);
  }
  if (relayPatches.length > 0) patch.relays = relayPatches;
  return changed ? patch : null;
}

function buildHolidayStepConfig(
  working: CloudState,
  portal: PortalContent,
  vocab: PortalVocabulary,
): { config: PortalContent['holidays']; toggleChanged: boolean; anyChanged: boolean } {
  const wantHolSec = (working.settings.holidaysForSecurity ?? 'No') === 'Yes';
  const toggleChanged = settingDiffersOnPortal(
    'holidaysForSecurity',
    working.settings,
    portal,
    vocab,
  );
  let anyChanged = toggleChanged;
  const holidays: HolidayEntry[] = portal.holidays.holidays.map((existing) => {
    const key = `holiday${existing.seq}`;
    if (!settingDiffersOnPortal(key, working.settings, portal, vocab)) {
      return { ...existing };
    }
    anyChanged = true;
    const want = working.settings[key] ?? '';
    if (want === '') return { ...existing, month: '', day: '' };
    const [m = '', d = ''] = want.split('/');
    return { ...existing, month: m.padStart(2, '0'), day: d.padStart(2, '0') };
  });
  return { config: { holidaysForSecurityLevels: wantHolSec, holidays }, toggleChanged, anyChanged };
}

function buildHoldOpenSteps(
  working: CloudState,
  portal: PortalContent,
  vocab: PortalVocabulary,
  nextId: (prefix: string) => string,
): CloudStep[] {
  const steps: CloudStep[] = [];
  let runningSlots: PortalContent['holdOpen'] | null = null;

  for (let i = 0; i < HOLD_OPEN_LABELS.length; i++) {
    const label = HOLD_OPEN_LABELS[i] ?? '1';
    const slotId = HOLD_OPEN_SLOT_IDS[i] ?? 1;
    const slotList = runningSlots ?? portal.holdOpen;
    const slotIdx = slotList.findIndex((s) => s.slot === slotId);
    const current = slotIdx >= 0 ? slotList[slotIdx] : undefined;
    if (!current) continue;

    const beginDiff = settingDiffersOnPortal(
      `holdOpen${label}Begin`,
      working.settings,
      portal,
      vocab,
    );
    const endDiff = settingDiffersOnPortal(`holdOpen${label}End`, working.settings, portal, vocab);
    const daysDiff = settingDiffersOnPortal(
      `holdOpen${label}Days`,
      working.settings,
      portal,
      vocab,
    );
    let relayDiff = false;
    for (const relayStr of Object.keys(current.relays)) {
      const relay = Number(relayStr);
      if (
        current.relays[relay] !==
        ((working.settings[`holdOpenRelay${relay}`] ?? '')[i] === '1')
      ) {
        relayDiff = true;
        break;
      }
    }
    if (!beginDiff && !endDiff && !daysDiff && !relayDiff) continue;

    if (!runningSlots) runningSlots = structuredClone(portal.holdOpen);
    const nextSlot = structuredClone(current);
    if (beginDiff) {
      nextSlot.beginTime = formatPortalTime12h(working.settings[`holdOpen${label}Begin`] ?? '');
    }
    if (endDiff) {
      nextSlot.endTime = formatPortalTime12h(working.settings[`holdOpen${label}End`] ?? '');
    }
    if (daysDiff) {
      nextSlot.days = dayMaskToPortalDays(working.settings[`holdOpen${label}Days`] ?? '');
    }
    if (relayDiff) {
      for (const relayStr of Object.keys(current.relays)) {
        const relay = Number(relayStr);
        nextSlot.relays[relay] = (working.settings[`holdOpenRelay${relay}`] ?? '')[i] === '1';
      }
    }
    steps.push({
      stepId: nextId(`hold_${label}`),
      kind: 'update_hold_open',
      slot: nextSlot,
      expectedBefore: structuredClone(runningSlots),
    });
    runningSlots[slotIdx] = nextSlot;
  }
  return steps;
}

function stripSecurityHolidayMeta(cfg: SecurityLevelConfig): SecurityLevelConfig {
  const copy = structuredClone(cfg);
  delete copy.timeZoneLabel;
  delete copy.isHolidayMode;
  return copy;
}

function buildSecurityLevelSteps(
  working: CloudState,
  portal: PortalContent,
  vocab: PortalVocabulary,
  nextId: (prefix: string) => string,
): { tz4: CloudStep[]; other: CloudStep[] } {
  const tz4: CloudStep[] = [];
  const other: CloudStep[] = [];

  for (let level = 2; level <= 30; level++) {
    for (const tz of [1, 2, 3, 4] as const) {
      const existing = decodeSecurityConfig(portal, level, tz);
      if (!existing) continue;
      const k = `sec${level}tz${tz}`;
      const beginDiff = settingDiffersOnPortal(`${k}Begin`, working.settings, portal, vocab);
      const endDiff = settingDiffersOnPortal(`${k}End`, working.settings, portal, vocab);
      const daysDiff = settingDiffersOnPortal(`${k}Days`, working.settings, portal, vocab);
      const relaysDiff = settingDiffersOnPortal(`${k}Relays`, working.settings, portal, vocab);
      const floorsDiff = settingDiffersOnPortal(`${k}Floors`, working.settings, portal, vocab);
      if (!beginDiff && !endDiff && !daysDiff && !relaysDiff && !floorsDiff) continue;

      // Security form never writes derived holiday button metadata.
      const next = stripSecurityHolidayMeta(existing);
      if (beginDiff) next.beginTime = formatPortalTime12h(working.settings[`${k}Begin`] ?? '');
      if (endDiff) next.endTime = formatPortalTime12h(working.settings[`${k}End`] ?? '');
      if (daysDiff) next.days = dayMaskToPortalDays(working.settings[`${k}Days`] ?? '');
      if (relaysDiff) {
        const mask = working.settings[`${k}Relays`] ?? '';
        for (const relayStr of Object.keys(existing.relays)) {
          next.relays[Number(relayStr)] = mask[Number(relayStr)] === '1';
        }
      }
      if (floorsDiff) {
        const enabledFloors = new Set(
          (working.settings[`${k}Floors`] ?? '').split(',').filter(Boolean).map(Number),
        );
        for (const [floorStr, info] of Object.entries(next.floors)) {
          info.enabled = enabledFloors.has(Number(floorStr));
        }
      }
      const step: CloudStep = {
        stepId: nextId(`sec_${level}_tz${tz}`),
        kind: 'update_security_level',
        config: next,
        expectedBefore: stripSecurityHolidayMeta(existing),
      };
      (tz === 4 ? tz4 : other).push(step);
    }
  }
  return { tz4, other };
}

function buildElevatorRefsStep(
  working: CloudState,
  portal: PortalContent,
  vocab: PortalVocabulary,
  nextId: (prefix: string) => string,
): CloudStep | null {
  let nextRefs: PortalContent['elevatorReferences'] | null = null;
  for (let i = 0; i < portal.elevatorReferences.length; i++) {
    const src = portal.elevatorReferences[i];
    if (!src) continue;
    const elevDiff = settingDiffersOnPortal(
      `elevator${src.index}Elevators`,
      working.settings,
      portal,
      vocab,
    );
    const timeDiff = settingDiffersOnPortal(
      `elevator${src.index}Time`,
      working.settings,
      portal,
      vocab,
    );
    if (!elevDiff && !timeDiff) continue;
    if (!nextRefs) nextRefs = structuredClone(portal.elevatorReferences);
    const ref = nextRefs[i];
    if (!ref) continue;
    if (elevDiff) {
      const mask = working.settings[`elevator${ref.index}Elevators`] ?? '';
      for (const elevStr of Object.keys(ref.elevators)) {
        ref.elevators[Number(elevStr)] = mask[Number(elevStr) - 1] === '1';
      }
    }
    if (timeDiff) {
      ref.text = secondsToMss(working.settings[`elevator${ref.index}Time`] ?? '');
    }
  }
  return nextRefs
    ? {
        stepId: nextId('elev_ref'),
        kind: 'update_elevator_references',
        references: nextRefs,
        expectedBefore: structuredClone(portal.elevatorReferences),
      }
    : null;
}

function buildRelayElevatorStep(
  working: CloudState,
  portal: PortalContent,
  vocab: PortalVocabulary,
  nextId: (prefix: string) => string,
): CloudStep | null {
  let next: PortalContent['relayElevator'] | null = null;
  for (const relayStr of Object.keys(portal.relayElevator.matrix)) {
    const key = `relay${relayStr}Elevators`;
    if (!settingDiffersOnPortal(key, working.settings, portal, vocab)) continue;
    if (!next) next = structuredClone(portal.relayElevator);
    const row = next.matrix[Number(relayStr)];
    if (!row) continue;
    const mask = working.settings[key] ?? '';
    for (const elevStr of Object.keys(row)) {
      row[Number(elevStr)] = mask[Number(elevStr) - 1] === '1';
    }
  }
  return next
    ? {
        stepId: nextId('relay_elev'),
        kind: 'update_relay_elevator',
        config: next,
        expectedBefore: structuredClone(portal.relayElevator),
      }
    : null;
}

function buildSystemMessageStep(
  working: CloudState,
  portal: PortalContent,
  vocab: PortalVocabulary,
  nextId: (prefix: string) => string,
): CloudStep | null {
  if (portal.systemMessage.mode !== 'Single Line') return null;
  const msgChanged = settingDiffersOnPortal('systemMessage', working.settings, portal, vocab);
  const instChanged = settingDiffersOnPortal('systemInstruction', working.settings, portal, vocab);
  if (!msgChanged && !instChanged) return null;
  return {
    stepId: nextId('sys_msg'),
    kind: 'update_system_message',
    config: {
      mode: 'Single Line',
      ...(msgChanged ? { singleLineMessage: working.settings.systemMessage ?? '' } : {}),
      ...(instChanged ? { singleLineInstructions: working.settings.systemInstruction ?? '' } : {}),
    },
    expectedBefore: structuredClone(portal.systemMessage),
  };
}

function buildAntiPassBackStep(
  working: CloudState,
  portal: PortalContent,
  nextId: (prefix: string) => string,
  vocab: PortalVocabulary,
): CloudStep | null {
  const diff = (key: string) => settingDiffersOnPortal(key, working.settings, portal, vocab);
  if (
    !diff('apbMode') &&
    !diff('apbCounterEvery') &&
    !diff('apbRelaysIn') &&
    !diff('apbRelaysOut') &&
    !diff('apbCounterReset') &&
    !diff('apbResyncAll') &&
    !diff('apbResyncList') &&
    !diff('apbScheduleEnabled') &&
    !diff('apbScheduleDays') &&
    !diff('apbScheduleTime')
  ) {
    return null;
  }
  const next = structuredClone(portal.antiPassBack);
  let changed = false;

  if (diff('apbMode')) {
    const label = vocab.apbMode[working.settings.apbMode ?? ''];
    if (label) {
      next.mode = label;
      changed = true;
    }
  }
  if (diff('apbCounterEvery')) {
    const label = vocab.apbCounterEvery[working.settings.apbCounterEvery ?? ''];
    if (label) {
      next.recordFacilityCounterEvery = label;
      changed = true;
    }
  }
  for (const [key, map] of [
    ['apbRelaysIn', next.relaysIn],
    ['apbRelaysOut', next.relaysOut],
  ] as const) {
    if (!diff(key)) continue;
    const enabled = new Set((working.settings[key] ?? '').split(',').filter(Boolean).map(Number));
    for (const relayStr of Object.keys(map)) {
      map[Number(relayStr)] = enabled.has(Number(relayStr));
    }
    changed = true;
  }
  if (diff('apbCounterReset')) {
    const val = working.settings.apbCounterReset ?? '';
    next.resetFacilityCounter = val !== '';
    next.facilityCounter = val;
    changed = true;
  }
  if (diff('apbResyncAll')) {
    next.resyncAllDevices = (working.settings.apbResyncAll ?? 'No') === 'Yes';
    changed = true;
  }
  if (diff('apbResyncList')) {
    const val = working.settings.apbResyncList ?? '';
    next.enableResyncList = val !== '';
    const parts = val === '' ? [] : val.split(',').map((s) => s.trim());
    next.resyncList = [
      parts[0] ?? '',
      parts[1] ?? '',
      parts[2] ?? '',
      parts[3] ?? '',
      parts[4] ?? '',
    ];
    changed = true;
  }
  if (diff('apbScheduleEnabled')) {
    next.enableScheduledResyncAll = (working.settings.apbScheduleEnabled ?? 'No') === 'Yes';
    changed = true;
  }
  if (diff('apbScheduleDays')) {
    next.scheduledResyncDays = dayMaskToPortalDays(working.settings.apbScheduleDays ?? '');
    changed = true;
  }
  if (diff('apbScheduleTime')) {
    next.scheduledResyncTime = formatPortalTime12h(working.settings.apbScheduleTime ?? '');
    changed = true;
  }

  if (!changed) return null;
  const {
    modeOptions: _modeOptions,
    recordFacilityCounterEveryOptions: _recordFacilityCounterEveryOptions,
    ...config
  } = next;
  return {
    stepId: nextId('apb'),
    kind: 'update_anti_pass_back',
    config,
    expectedBefore: structuredClone(portal.antiPassBack),
  };
}

function buildFacilityCodesStep(
  working: CloudState,
  portal: PortalContent,
  vocab: PortalVocabulary,
  nextId: (prefix: string) => string,
): CloudStep | null {
  const enabledDiff = settingDiffersOnPortal('facilityEnabled', working.settings, portal, vocab);
  let anyCodeDiff = false;
  for (const entry of portal.facilityCodes.codes) {
    if (settingDiffersOnPortal(`facilityCode${entry.index}`, working.settings, portal, vocab)) {
      anyCodeDiff = true;
      break;
    }
  }
  if (!enabledDiff && !anyCodeDiff) return null;
  const next = structuredClone(portal.facilityCodes);
  if (enabledDiff) {
    next.enabled = (working.settings.facilityEnabled ?? 'No') === 'Yes';
  }
  if (anyCodeDiff) {
    for (const entry of next.codes) {
      const key = `facilityCode${entry.index}`;
      if (!settingDiffersOnPortal(key, working.settings, portal, vocab)) continue;
      const want = working.settings[key] ?? '';
      entry.value = want === '' ? '' : want.padStart(3, '0');
    }
  }
  return {
    stepId: nextId('facility'),
    kind: 'update_facility_codes',
    config: next,
    expectedBefore: structuredClone(portal.facilityCodes),
  };
}

/**
 * Builds `expectedBefore` for `update_relays`: always omits derived `holdOpen`
 * indicators on every relay row; omits Tracker availability and child flags when hidden
 * behind `trackerEnabled === false`.
 */
function toRelaysExpectedBefore(
  cfg: PortalContent['relaysConfig'],
  opts?: { omitAvailability?: boolean; omitChildFlags?: boolean; omitTimes?: readonly number[] },
): RelaysExpectedBefore {
  const omitAvail = opts?.omitAvailability === true;
  const omitChildren = opts?.omitChildFlags === true;
  const omitTimes = new Set(opts?.omitTimes ?? []);
  return {
    relays: cfg.relays
      .filter((r) => (!omitAvail && !omitChildren) || r.index <= 2)
      .map((r) => ({
        index: r.index,
        header: r.header,
        description: r.description,
        ...(!omitTimes.has(r.index) ? { time: r.time } : {}),
      })),
    ...(!omitAvail
      ? {
          tracker1Available: cfg.tracker1Available,
          tracker2Available: cfg.tracker2Available,
        }
      : {}),
    ...(!omitChildren
      ? {
          tracker1Enabled: cfg.tracker1Enabled,
          tracker2Enabled: cfg.tracker2Enabled,
        }
      : {}),
  };
}

function ensureExpansionRelays(relays: RelayConfig[], start: number, end: number): void {
  for (let index = start; index <= end; index++) {
    if (!relays.some((r) => r.index === index)) {
      relays.push({ index, header: `Relay ${index}`, holdOpen: false, description: '', time: '' });
    }
  }
  relays.sort((a, b) => a.index - b.index);
}

/**
 * Indexed directory used during replay so 3,000-owner updates run in $O(1)$ per step
 * while sharing the exact same single `applyStep` implementation as copy-on-write mode.
 */
interface ReplayDirectory {
  residents: Map<string, Resident>;
  vendors: Map<string, Vendor>;
  padWidth: number;
  dupNorm: Set<string>;
}

function buildReplayDirectory(portal: PortalContent, padWidth: number): ReplayDirectory {
  const residents = new Map<string, Resident>();
  const vendors = new Map<string, Vendor>();
  const dupNorm = new Set<string>();
  for (const r of portal.residents) {
    const code = normalizeDirectoryCode(r.directoryCode, padWidth);
    if (code === '') continue;
    if (residents.has(code) || vendors.has(code)) {
      dupNorm.add(code);
      continue;
    }
    residents.set(code, r);
  }
  for (const v of portal.vendors) {
    const code = normalizeDirectoryCode(v.directoryCode, padWidth);
    if (code === '') continue;
    if (residents.has(code) || vendors.has(code)) {
      dupNorm.add(code);
      continue;
    }
    vendors.set(code, v);
  }
  return { residents, vendors, padWidth, dupNorm };
}

interface StepApplyResult {
  portal: PortalContent;
  touchedNormCode: string | null;
  settingsChanged: boolean;
}

/**
 * Single authoritative implementation per `CloudStep` kind shared by planning, replay, and
 * post-apply verification. Matches owners by normalized directory code, never
 * mutates `portal` or untouched shared branches, and writes only form-writable fields.
 */
function applyStep(portal: PortalContent, step: CloudStep, dir?: ReplayDirectory): StepApplyResult {
  const padWidth = dir?.padWidth ?? portalDirDigits(portal);
  const normOf = (code: string) => normalizeDirectoryCode(code, padWidth);
  const getResident = (norm: string): { row: Resident | undefined; idx: number } => {
    if (dir) return { row: dir.residents.get(norm), idx: -1 };
    const idx = portal.residents.findIndex((r) => normOf(r.directoryCode) === norm);
    return { row: idx >= 0 ? portal.residents[idx] : undefined, idx };
  };
  const getVendor = (norm: string): { row: Vendor | undefined; idx: number } => {
    if (dir) return { row: dir.vendors.get(norm), idx: -1 };
    const idx = portal.vendors.findIndex((v) => normOf(v.directoryCode) === norm);
    return { row: idx >= 0 ? portal.vendors[idx] : undefined, idx };
  };
  const putResident = (norm: string, row: Resident, idx: number): PortalContent => {
    if (dir) {
      dir.residents.set(norm, row);
      return portal;
    }
    const nextResidents = [...portal.residents];
    if (idx >= 0) nextResidents[idx] = row;
    else nextResidents.push(row);
    return { ...portal, residents: nextResidents };
  };
  const putVendor = (norm: string, row: Vendor, idx: number): PortalContent => {
    if (dir) {
      dir.vendors.set(norm, row);
      return portal;
    }
    const nextVendors = [...portal.vendors];
    if (idx >= 0) nextVendors[idx] = row;
    else nextVendors.push(row);
    return { ...portal, vendors: nextVendors };
  };

  switch (step.kind) {
    case 'delete_device': {
      const norm = normOf(step.directoryCode);
      if (step.tab === 'resident') {
        const found = getResident(norm);
        if (!found.row) throw new Error(`${step.stepId}: owner ${step.directoryCode} missing`);
        const cardIdx = found.row.cards.findIndex((c) => c.device === step.device);
        if (cardIdx < 0) throw new Error(`${step.stepId}: device ${step.device} missing`);
        const nextCards = [...found.row.cards];
        nextCards.splice(cardIdx, 1);
        return {
          portal: putResident(norm, { ...found.row, cards: nextCards }, found.idx),
          touchedNormCode: norm,
          settingsChanged: false,
        };
      }
      const found = getVendor(norm);
      if (!found.row) throw new Error(`${step.stepId}: owner ${step.directoryCode} missing`);
      const cardIdx = found.row.cards.findIndex((c) => c.device === step.device);
      if (cardIdx < 0) throw new Error(`${step.stepId}: device ${step.device} missing`);
      const nextCards = [...found.row.cards];
      nextCards.splice(cardIdx, 1);
      return {
        portal: putVendor(norm, { ...found.row, cards: nextCards }, found.idx),
        touchedNormCode: norm,
        settingsChanged: false,
      };
    }
    case 'add_device': {
      const norm = normOf(step.directoryCode);
      if (step.tab === 'resident') {
        const found = getResident(norm);
        if (!found.row) throw new Error(`${step.stepId}: owner ${step.directoryCode} missing`);
        const nextCards = [
          ...found.row.cards,
          { device: step.data.device, notes: step.data.notes ?? '' },
        ];
        return {
          portal: putResident(norm, { ...found.row, cards: nextCards }, found.idx),
          touchedNormCode: norm,
          settingsChanged: false,
        };
      }
      const found = getVendor(norm);
      if (!found.row) throw new Error(`${step.stepId}: owner ${step.directoryCode} missing`);
      const nextCards = [
        ...found.row.cards,
        { device: step.data.device, notes: step.data.notes ?? '' },
      ];
      return {
        portal: putVendor(norm, { ...found.row, cards: nextCards }, found.idx),
        touchedNormCode: norm,
        settingsChanged: false,
      };
    }
    case 'delete_resident': {
      const norm = normOf(step.directoryCode);
      const found = getResident(norm);
      if (!found.row) throw new Error(`${step.stepId}: resident ${step.directoryCode} missing`);
      if (dir) {
        dir.residents.delete(norm);
        return { portal, touchedNormCode: norm, settingsChanged: false };
      }
      const nextResidents = [...portal.residents];
      nextResidents.splice(found.idx, 1);
      return {
        portal: { ...portal, residents: nextResidents },
        touchedNormCode: norm,
        settingsChanged: false,
      };
    }
    case 'delete_vendor': {
      const norm = normOf(step.directoryCode);
      const found = getVendor(norm);
      if (!found.row) throw new Error(`${step.stepId}: vendor ${step.directoryCode} missing`);
      if (dir) {
        dir.vendors.delete(norm);
        return { portal, touchedNormCode: norm, settingsChanged: false };
      }
      const nextVendors = [...portal.vendors];
      nextVendors.splice(found.idx, 1);
      return {
        portal: { ...portal, vendors: nextVendors },
        touchedNormCode: norm,
        settingsChanged: false,
      };
    }
    case 'add_resident': {
      const code = step.data.directoryCode ?? '';
      const norm = normOf(code);
      if (getResident(norm).row || getVendor(norm).row) {
        throw new Error(`${step.stepId}: directory code ${code} already exists`);
      }
      const row: Resident = {
        id: `replay-${step.stepId}`,
        name: step.data.name ?? '',
        hide: step.data.hide ?? false,
        areaCode: step.data.areaCode ?? '',
        phone: step.data.phone ?? '',
        directoryCode: code,
        entryCode: step.data.entryCode ?? '',
        securityLevel: step.data.securityLevel ?? '01',
        deviceType: 'Card',
        device: '',
        multiDevice: '',
        floor: step.data.floor ?? '',
        elevatorRefno: step.data.elevatorRefno ?? '',
        notes: step.data.notes ?? '',
        extraDevices: '',
        cards: [],
      };
      return { portal: putResident(norm, row, -1), touchedNormCode: norm, settingsChanged: false };
    }
    case 'add_vendor': {
      const code = step.data.directoryCode ?? '';
      const norm = normOf(code);
      if (getResident(norm).row || getVendor(norm).row) {
        throw new Error(`${step.stepId}: directory code ${code} already exists`);
      }
      const row: Vendor = {
        id: `replay-${step.stepId}`,
        name: step.data.name ?? '',
        directoryCode: code,
        entryCode: step.data.entryCode ?? '',
        securityLevel: step.data.securityLevel ?? '01',
        deviceType: 'Card',
        device: '',
        multiDevice: '',
        floor: step.data.floor ?? '',
        elevatorRefno: step.data.elevatorRefno ?? '',
        notes: step.data.notes ?? '',
        extraDevices: '',
        cards: [],
      };
      return { portal: putVendor(norm, row, -1), touchedNormCode: norm, settingsChanged: false };
    }
    case 'update_resident': {
      const norm = normOf(step.directoryCode);
      const found = getResident(norm);
      if (!found.row) throw new Error(`${step.stepId}: resident ${step.directoryCode} missing`);
      const nextRow: Resident = { ...found.row };
      if (step.data.name !== undefined) nextRow.name = step.data.name;
      if (step.data.hide !== undefined) nextRow.hide = step.data.hide;
      if (step.data.areaCode !== undefined) nextRow.areaCode = step.data.areaCode;
      if (step.data.phone !== undefined) nextRow.phone = step.data.phone;
      if (step.data.entryCode !== undefined) nextRow.entryCode = step.data.entryCode;
      if (step.data.securityLevel !== undefined) nextRow.securityLevel = step.data.securityLevel;
      if (step.data.floor !== undefined) nextRow.floor = step.data.floor;
      if (step.data.elevatorRefno !== undefined) nextRow.elevatorRefno = step.data.elevatorRefno;
      if (step.data.notes !== undefined) nextRow.notes = step.data.notes;
      return {
        portal: putResident(norm, nextRow, found.idx),
        touchedNormCode: norm,
        settingsChanged: false,
      };
    }
    case 'update_vendor': {
      const norm = normOf(step.directoryCode);
      const found = getVendor(norm);
      if (!found.row) throw new Error(`${step.stepId}: vendor ${step.directoryCode} missing`);
      const nextRow: Vendor = { ...found.row };
      if (step.data.name !== undefined) nextRow.name = step.data.name;
      if (step.data.entryCode !== undefined) nextRow.entryCode = step.data.entryCode;
      if (step.data.securityLevel !== undefined) nextRow.securityLevel = step.data.securityLevel;
      if (step.data.floor !== undefined) nextRow.floor = step.data.floor;
      if (step.data.elevatorRefno !== undefined) nextRow.elevatorRefno = step.data.elevatorRefno;
      if (step.data.notes !== undefined) nextRow.notes = step.data.notes;
      return {
        portal: putVendor(norm, nextRow, found.idx),
        touchedNormCode: norm,
        settingsChanged: false,
      };
    }
    case 'update_system_info': {
      const wasTrackerEnabled = portal.systemInfo.trackerEnabled;
      const { relays, ...scalars } = step.data;
      const nextSysRelays = portal.systemInfo.relays.map((r) => ({ ...r }));
      const nextSysInfo = { ...portal.systemInfo, ...scalars, relays: nextSysRelays };
      for (const rPatch of relays ?? []) {
        const target = nextSysRelays.find((r) => r.relayIndex === rPatch.relayIndex);
        if (!target) throw new Error(`${step.stepId}: relay ${rPatch.relayIndex} missing`);
        Object.assign(target, rPatch);
      }
      let nextRelaysCfg = portal.relaysConfig;
      if (!wasTrackerEnabled && nextSysInfo.trackerEnabled) {
        nextRelaysCfg = {
          ...portal.relaysConfig,
          tracker1Available: true,
          tracker2Available: true,
        };
      } else if (wasTrackerEnabled && !nextSysInfo.trackerEnabled) {
        nextRelaysCfg = {
          ...portal.relaysConfig,
          tracker1Available: false,
          tracker2Available: false,
          tracker1Enabled: false,
          tracker2Enabled: false,
          relays: portal.relaysConfig.relays.filter((r) => r.index <= 2).map((r) => ({ ...r })),
        };
      }
      return {
        portal: { ...portal, systemInfo: nextSysInfo, relaysConfig: nextRelaysCfg },
        touchedNormCode: null,
        settingsChanged: true,
      };
    }
    case 'update_relays': {
      const nextRelays = portal.relaysConfig.relays.map((r) => ({ ...r }));
      const nextCfg = { ...portal.relaysConfig, relays: nextRelays };
      const t1Prev = portal.relaysConfig.tracker1Enabled;
      const t2Prev = portal.relaysConfig.tracker2Enabled;
      if (step.options?.tracker1Enabled !== undefined) {
        const next = step.options.tracker1Enabled;
        if (next && !t1Prev) {
          ensureExpansionRelays(nextRelays, 11, 18);
        } else if (!next && t1Prev) {
          nextCfg.relays = nextRelays.filter((r) => r.index < 11 || r.index > 18);
        }
        nextCfg.tracker1Enabled = next;
      }
      if (step.options?.tracker2Enabled !== undefined) {
        const next = step.options.tracker2Enabled;
        if (next && !t2Prev) {
          ensureExpansionRelays(nextCfg.relays, 3, 10);
        } else if (!next && t2Prev) {
          nextCfg.relays = nextCfg.relays.filter((r) => r.index < 3 || r.index > 10);
        }
        nextCfg.tracker2Enabled = next;
      }
      for (const rPatch of step.relays) {
        const target = nextCfg.relays.find((r) => r.index === rPatch.index);
        if (!target) throw new Error(`${step.stepId}: relay ${rPatch.index} missing`);
        if (rPatch.time !== undefined) target.time = rPatch.time;
        if (rPatch.holdOpen !== undefined) target.holdOpen = rPatch.holdOpen;
        if (rPatch.description !== undefined) target.description = rPatch.description;
      }
      return {
        portal: { ...portal, relaysConfig: nextCfg },
        touchedNormCode: null,
        settingsChanged: true,
      };
    }
    case 'update_holidays': {
      const flipped =
        portal.holidays.holidaysForSecurityLevels !== step.config.holidaysForSecurityLevels;
      if (!flipped) {
        return {
          portal: { ...portal, holidays: structuredClone(step.config) },
          touchedNormCode: null,
          settingsChanged: true,
        };
      }
      const isHol = step.config.holidaysForSecurityLevels;
      const nextLevels: PortalContent['securityLevels'] = {};
      for (const [k, cfg] of Object.entries(portal.securityLevels)) {
        nextLevels[k] =
          cfg.timeZone === 4
            ? { ...cfg, timeZoneLabel: isHol ? 'HOL' : 'TZ4', isHolidayMode: isHol }
            : cfg;
      }
      return {
        portal: { ...portal, holidays: structuredClone(step.config), securityLevels: nextLevels },
        touchedNormCode: null,
        settingsChanged: true,
      };
    }
    case 'update_security_level': {
      const key = `${step.config.level}:${step.config.timeZone}`;
      const existing = portal.securityLevels[key];
      if (!existing) throw new Error(`${step.stepId}: security level ${key} missing`);
      // Security form never writes derived holiday button metadata.
      const nextCfg = stripSecurityHolidayMeta(step.config);
      if (existing.timeZoneLabel !== undefined) nextCfg.timeZoneLabel = existing.timeZoneLabel;
      if (existing.isHolidayMode !== undefined) nextCfg.isHolidayMode = existing.isHolidayMode;
      return {
        portal: { ...portal, securityLevels: { ...portal.securityLevels, [key]: nextCfg } },
        touchedNormCode: null,
        settingsChanged: true,
      };
    }
    case 'update_hold_open': {
      const idx = portal.holdOpen.findIndex((s) => s.slot === step.slot.slot);
      if (idx < 0) throw new Error(`${step.stepId}: hold-open slot ${step.slot.slot} missing`);
      const nextHoldOpen = [...portal.holdOpen];
      nextHoldOpen[idx] = structuredClone(step.slot);
      return {
        portal: { ...portal, holdOpen: nextHoldOpen },
        touchedNormCode: null,
        settingsChanged: true,
      };
    }
    case 'update_facility_codes':
      return {
        portal: { ...portal, facilityCodes: structuredClone(step.config) },
        touchedNormCode: null,
        settingsChanged: true,
      };
    case 'update_elevator_references':
      return {
        portal: { ...portal, elevatorReferences: structuredClone(step.references) },
        touchedNormCode: null,
        settingsChanged: true,
      };
    case 'update_relay_elevator':
      return {
        portal: { ...portal, relayElevator: structuredClone(step.config) },
        touchedNormCode: null,
        settingsChanged: true,
      };
    case 'update_anti_pass_back':
      return {
        portal: {
          ...portal,
          antiPassBack: {
            ...structuredClone(step.config),
            modeOptions: [...portal.antiPassBack.modeOptions],
            recordFacilityCounterEveryOptions: [
              ...portal.antiPassBack.recordFacilityCounterEveryOptions,
            ],
          },
        },
        touchedNormCode: null,
        settingsChanged: true,
      };
    case 'update_system_message': {
      if (portal.systemMessage.mode !== step.config.mode) {
        throw new Error(`${step.stepId}: system message mode mismatch`);
      }
      const nextMsg = structuredClone(portal.systemMessage);
      if (nextMsg.mode === 'Single Line' && step.config.mode === 'Single Line') {
        if (step.config.singleLineMessage !== undefined) {
          nextMsg.singleLineMessage = step.config.singleLineMessage;
        }
        if (step.config.singleLineInstructions !== undefined) {
          nextMsg.singleLineInstructions = step.config.singleLineInstructions;
        }
      } else if (nextMsg.mode === '8 Line' && step.config.mode === '8 Line') {
        if (step.config.eightLineMessages !== undefined) {
          nextMsg.eightLineMessages = [...step.config.eightLineMessages];
        }
        if (step.config.eightLineInstructions !== undefined) {
          nextMsg.eightLineInstructions = [...step.config.eightLineInstructions];
        }
      }
      return {
        portal: { ...portal, systemMessage: nextMsg },
        touchedNormCode: null,
        settingsChanged: true,
      };
    }
  }
}

/**
 * Pure step executor shared by `planCloudSteps` (to chain `expectedBefore`), `applyStepsToPortal`,
 * and post-apply exact verification. Uses structural sharing and never mutates `portal`.
 */
export function applyStepToPortal(portal: PortalContent, step: CloudStep): PortalContent {
  return applyStep(portal, step).portal;
}

/** Applies an ordered step plan to `portal` using structural sharing (no full-portal clone). */
export function applyStepsToPortal(
  portal: PortalContent,
  steps: readonly CloudStep[],
): PortalContent {
  let next = portal;
  for (const step of steps) {
    next = applyStep(next, step).portal;
  }
  return next;
}

/**
 * Computes the single expected post-apply portal projection from `preflight` and `steps`.
 * Shared by applied card-note owner selection and `verifyPostApplyIntent`.
 */
export function expectedPortalAfter(
  preflight: PortalContent,
  steps: readonly CloudStep[],
): PortalContent {
  return applyStepsToPortal(preflight, steps);
}

/** Dispatch evidence controlling which replay prefixes are valid for an unfinished writer. */
export interface ReplayEvidence {
  /** True when `appliedSteps` came from an authoritative sidecar state or cancel response. */
  evidenceComplete: boolean;
  /** Recorded step dispatches from `gate_cloud_operations.applied_steps`. */
  appliedSteps: readonly AppliedStepRecord[];
  /** True only when the sidecar was observed to finish applying every planned step. */
  applyCompleted: boolean;
}

/** Unfinished latest-writer replay spec checked lazily with one moving portal state. */
export interface PendingReplay {
  snapshot: PortalContent;
  stepPlan: readonly CloudStep[];
  evidence: ReplayEvidence;
}

function computeAllowedReplayIndices(
  stepPlan: readonly CloudStep[],
  evidence: ReplayEvidence,
): Set<number> {
  if (stepPlan.length === 0) return new Set([0]);
  const indices: number[] = [];
  if (evidence.applyCompleted) {
    indices.push(stepPlan.length);
  } else {
    const stepIndexById = new Map(stepPlan.map((step, i) => [step.stepId, i]));
    let lastAppliedIdx = -1;
    let trailingIndIdx = -1;
    for (const rec of evidence.appliedSteps) {
      const idx = stepIndexById.get(rec.stepId);
      if (idx === undefined) continue;
      if (rec.status === 'applied' && idx > lastAppliedIdx) {
        lastAppliedIdx = idx;
      } else if (rec.status === 'indeterminate' && idx > trailingIndIdx) {
        trailingIndIdx = idx;
      }
    }
    const startIdx = lastAppliedIdx + 1;
    if (evidence.evidenceComplete) {
      const endIdx = trailingIndIdx >= startIdx ? trailingIndIdx + 1 : startIdx;
      for (let i = startIdx; i <= endIdx; i++) indices.push(i);
    } else {
      for (let i = startIdx; i <= stepPlan.length; i++) indices.push(i);
    }
  }
  return new Set(indices.filter((i) => i >= 0 && i <= stepPlan.length));
}

function compareStates(
  target: CloudState,
  actual: CloudState,
  surface: 'board' | 'portal',
): CloudConflictItem[] {
  const conflicts: CloudConflictItem[] = [];
  const allCodes = [
    ...new Set([...Object.keys(target.entries), ...Object.keys(actual.entries)]),
  ].sort();

  for (const code of allCodes) {
    const want = target.entries[code];
    const have = actual.entries[code];
    if (
      surface === 'portal' &&
      !want &&
      have &&
      isBlankDirectoryEntry(have) &&
      !(code in actual.blankAccess)
    ) {
      continue;
    }
    const fields = diffDirectoryEntry(want, have, { surface });
    if (fields.length > 0) {
      conflicts.push({ kind: (want ?? have)?.tab ?? 'resident', directoryCode: code, fields });
    }
  }

  const settingFields: string[] = [];
  for (const codec of CLOUD_SETTING_CODECS) {
    const want = target.settings[codec.key] ?? '';
    const have = actual.settings[codec.key] ?? '';
    if (surface === 'portal') {
      // In Single Line mode, skip displayLine1..8 only when all 8 portal lines are blank (absent).
      if (
        codec.key.startsWith('displayLine') &&
        actual.displayMode !== '8 Line' &&
        actual.settings[codec.key] === undefined &&
        !actual.undecodedSettings.includes(codec.key)
      ) {
        continue;
      }
      if (actual.settings[codec.key] === undefined) {
        if (!codec.isEmpty(want) || actual.undecodedSettings.includes(codec.key)) {
          settingFields.push(codec.key);
        }
        continue;
      }
    }
    if (!codec.equals(want, have, surface)) {
      settingFields.push(codec.key);
    }
  }
  if (target.areaCodeMode !== null && target.areaCodeMode !== actual.areaCodeMode) {
    settingFields.push('areaCodeMode');
  }
  if (target.tracker !== null && !sameTrackerIntent(target.tracker, actual.tracker)) {
    settingFields.push('tracker');
  }
  if (surface === 'board' && blankAccessDiffs(target, actual).length > 0) {
    settingFields.push('blankAccess');
  }
  if (settingFields.length > 0) {
    conflicts.push({ kind: 'setting', fields: [...new Set(settingFields)].sort() });
  }
  return conflicts;
}

/** Input to {@link checkPortalConflicts}. */
export interface CheckPortalConflictsInput {
  base: CloudState;
  working: CloudState;
  portal: PortalContent;
  /** Unfinished latest-writer replay checked with a single moving state. */
  pendingReplay?: PendingReplay | null;
  lastVerifiedTracker?: TrackerIntent | null;
  /** Resolved single Tracker target from {@link resolveTrackerTarget}. */
  trackerTarget?: TrackerIntent | null;
  blankLevel?: string;
  vocab?: PortalVocabulary;
}

/** Conflict classification returned by {@link checkPortalConflicts}. */
export interface PortalConflictResult {
  recovery: 'overwrite' | 'repair_in_portal';
  conflicts: CloudConflictItem[];
}

/**
 * Checks live portal content against `base`, `working`, and any allowed replay prefixes using
 * ONE moving portal state ($O(\text{directory})$ memory).
 * Unknown/unreadable content and structural issues always return `recovery: 'repair_in_portal'`.
 * Value drift always returns `recovery: 'overwrite'`.
 */
export function checkPortalConflicts(
  input: CheckPortalConflictsInput,
): PortalConflictResult | null {
  const vocab = input.vocab ?? PORTAL_LABELS;
  const zeroRow = classifyPortalZeroRow(input.portal, input.base.unassignedCards, {
    baseEntries: input.base.entries,
    workingEntries: input.working.entries,
  });
  const portalState = projectPortalState(input.portal, {
    dirDigits: input.working.dirDigits ?? undefined,
    blankLevel: input.blankLevel ?? input.working.defaultAccess?.securityLevel,
    baseUnassignedCards: input.base.unassignedCards,
    vocab,
  });

  const repairConflicts: CloudConflictItem[] = [];
  if (hasUnverifiedApbLabels(vocab)) {
    repairConflicts.push({ kind: 'setting', fields: ['apbMode', 'apbCounterEvery'] });
  }
  const workingZeroConflict = findWorkingZeroEntryWithBaseUnassignedCard(input.base, input.working);
  if (workingZeroConflict) {
    repairConflicts.push({
      kind: workingZeroConflict.tab,
      directoryCode: workingZeroConflict.directoryCode,
      fields: ['directoryCode'],
    });
  }
  if (zeroRow.kind === 'ambiguous') {
    repairConflicts.push({
      kind: zeroRow.tab,
      directoryCode: zeroRow.rawCode,
      fields: ['directoryCode'],
    });
  }
  for (const issue of portalState.directoryIssues) {
    repairConflicts.push({
      kind: issue.tabs[0] ?? 'resident',
      directoryCode: issue.directoryCode,
      fields: ['directoryCode'],
    });
  }
  const portalDupes = collectLiveCardNotes(
    input.portal,
    portalDirDigits(input.portal, input.working.dirDigits),
  ).duplicateOwners;
  for (const ref of portalDupes) {
    repairConflicts.push({
      kind: ref.tab,
      directoryCode: ref.directoryCode,
      fields: ['cards'],
    });
  }
  const displayLineDiffs = collectNonWritableDisplayLineDiffs(input.working, input.portal, vocab);
  if (displayLineDiffs.length > 0) {
    repairConflicts.push({ kind: 'setting', fields: displayLineDiffs });
  }
  const unknownFields = collectUnknownPortalFields(
    input.base,
    input.working,
    input.portal,
    portalState,
    vocab,
  );
  if (unknownFields.length > 0) {
    repairConflicts.push({ kind: 'setting', fields: unknownFields });
  }
  if (repairConflicts.length > 0) {
    return { recovery: 'repair_in_portal', conflicts: repairConflicts };
  }

  const matchesLiveEntry = (code: string, candidate: CloudDirectoryEntry | undefined): boolean => {
    const liveEntry = portalState.entries[code];
    if (
      !candidate &&
      liveEntry &&
      isBlankDirectoryEntry(liveEntry) &&
      !(code in portalState.blankAccess)
    ) {
      return true;
    }
    return diffDirectoryEntry(candidate, liveEntry, { surface: 'portal' }).length === 0;
  };

  // Seed unmatched items from base & working first.
  const allCodes = new Set<string>([
    ...Object.keys(input.base.entries),
    ...Object.keys(input.working.entries),
    ...Object.keys(portalState.entries),
  ]);
  const unmatchedCodes = new Set<string>();
  for (const code of allCodes) {
    if (
      !matchesLiveEntry(code, input.base.entries[code]) &&
      !matchesLiveEntry(code, input.working.entries[code])
    ) {
      unmatchedCodes.add(code);
    }
  }

  const unmatchedSettings = new Map<string, CloudSettingCodec>();
  for (const codec of CLOUD_SETTING_CODECS) {
    const baseCmp = inspectSettingWithPortal(
      codec,
      input.base.settings[codec.key] ?? '',
      input.portal,
      vocab,
    );
    const workCmp = inspectSettingWithPortal(
      codec,
      input.working.settings[codec.key] ?? '',
      input.portal,
      vocab,
    );
    if (baseCmp.status !== 'different' && workCmp.status !== 'different') continue;
    if (baseCmp.status === 'same' || workCmp.status === 'same') continue;
    unmatchedSettings.set(codec.key, codec);
  }

  let areaCodeMatched =
    portalState.areaCodeMode === null ||
    input.base.areaCodeMode === portalState.areaCodeMode ||
    input.working.areaCodeMode === portalState.areaCodeMode;

  const portalTracker = portalTrackerOf(input.portal);
  const targetTracker =
    input.trackerTarget !== undefined ? input.trackerTarget : input.working.tracker;
  const hasTrackerCandidate =
    input.base.tracker !== null || targetTracker !== null || Boolean(input.lastVerifiedTracker);
  let trackerMatched =
    (input.base.tracker !== null && sameTrackerIntent(input.base.tracker, portalTracker)) ||
    (targetTracker !== null && sameTrackerIntent(targetTracker, portalTracker)) ||
    (input.lastVerifiedTracker !== undefined &&
      input.lastVerifiedTracker !== null &&
      sameTrackerIntent(input.lastVerifiedTracker, portalTracker));

  // Lazy single-moving-state replay (O(directory) memory, O(directory + steps) time).
  const needsReplay =
    input.pendingReplay &&
    (unmatchedCodes.size > 0 || unmatchedSettings.size > 0 || !areaCodeMatched || !trackerMatched);
  if (needsReplay && input.pendingReplay) {
    const wanted = computeAllowedReplayIndices(
      input.pendingReplay.stepPlan,
      input.pendingReplay.evidence,
    );
    if (wanted.size > 0) {
      const maxIdx = Math.max(...wanted);
      let runningPortal = input.pendingReplay.snapshot;
      const snapPadWidth = portalDirDigits(runningPortal, input.working.dirDigits);
      const dir = buildReplayDirectory(runningPortal, snapPadWidth);

      const replayMatchedCodes = new Set<string>();
      const replayMatchedSettings = new Set<string>();
      let replayAreaMatched = false;
      // Tracker is compared only at allowed replay indices in `wanted`, never pre-matched from snapshot 0.
      let replayTrackerMatched = false;
      let checkedFull = false;
      let touchedCodes = new Set<string>();
      let settingsTouched = true;
      let replayOk = true;

      const checkCode = (code: string) => {
        if (replayMatchedCodes.has(code) || dir.dupNorm.has(code)) return;
        const res = dir.residents.get(code);
        const ven = dir.vendors.get(code);
        const candidate = res
          ? projectPortalRow(res, 'resident', snapPadWidth, vocab)
          : ven
            ? projectPortalRow(ven, 'vendor', snapPadWidth, vocab)
            : undefined;
        if (matchesLiveEntry(code, candidate)) {
          replayMatchedCodes.add(code);
        }
      };

      const checkSettingsAtCurrentState = () => {
        settingsTouched = false;
        for (const [key, codec] of unmatchedSettings) {
          if (replayMatchedSettings.has(key)) continue;
          const liveVal = portalState.settings[key] ?? '';
          const snapRead = codec.readPortal(runningPortal, vocab);
          if (snapRead.status === 'value' && codec.equals(snapRead.value, liveVal, 'portal')) {
            replayMatchedSettings.add(key);
          }
        }
        if (!areaCodeMatched && !replayAreaMatched) {
          const snapArea = decodePortalAreaCodeLabel(runningPortal.systemInfo.areaCodes, vocab);
          if (snapArea === portalState.areaCodeMode) replayAreaMatched = true;
        }
        if (
          !trackerMatched &&
          !replayTrackerMatched &&
          sameTrackerIntent(portalTrackerOf(runningPortal), portalTracker)
        ) {
          replayTrackerMatched = true;
        }
      };

      const checkAllowedAtCurrentState = () => {
        if (!checkedFull) {
          checkedFull = true;
          for (const code of unmatchedCodes) checkCode(code);
          settingsTouched = true;
        } else if (touchedCodes.size > 0) {
          for (const code of touchedCodes) {
            if (unmatchedCodes.has(code)) checkCode(code);
          }
          touchedCodes = new Set<string>();
        }
        if (settingsTouched) checkSettingsAtCurrentState();
      };

      if (wanted.has(0)) checkAllowedAtCurrentState();
      for (let i = 0; i < maxIdx; i++) {
        const step = input.pendingReplay.stepPlan[i];
        if (!step) {
          replayOk = false;
          break;
        }
        let res: StepApplyResult;
        try {
          res = applyStep(runningPortal, step, dir);
        } catch {
          replayOk = false;
          break;
        }
        runningPortal = res.portal;
        if (res.touchedNormCode !== null) touchedCodes.add(res.touchedNormCode);
        if (res.settingsChanged) settingsTouched = true;
        if (wanted.has(i + 1)) checkAllowedAtCurrentState();
      }

      if (replayOk) {
        for (const code of replayMatchedCodes) unmatchedCodes.delete(code);
        for (const key of replayMatchedSettings) unmatchedSettings.delete(key);
        areaCodeMatched = areaCodeMatched || replayAreaMatched;
        trackerMatched = trackerMatched || replayTrackerMatched;
      }
    }
  }

  const driftConflicts: CloudConflictItem[] = [];
  for (const code of [...unmatchedCodes].sort()) {
    const liveEntry = portalState.entries[code];
    const ref = liveEntry ?? input.working.entries[code] ?? input.base.entries[code];
    driftConflicts.push({
      kind: ref?.tab ?? 'resident',
      directoryCode: code,
      fields: diffDirectoryEntry(
        input.working.entries[code] ?? input.base.entries[code],
        liveEntry,
        { surface: 'portal' },
      ),
    });
  }
  const settingFields = [...unmatchedSettings.keys()];
  if (!areaCodeMatched) settingFields.push('areaCodeMode');
  if (hasTrackerCandidate && !trackerMatched) settingFields.push('tracker');
  if (settingFields.length > 0) {
    driftConflicts.push({ kind: 'setting', fields: [...new Set(settingFields)].sort() });
  }
  if (driftConflicts.length === 0) return null;
  return { recovery: 'overwrite', conflicts: driftConflicts };
}

/** Result returned by {@link planCloudSteps}. */
export interface CloudStepPlanResult {
  steps: CloudStep[];
  /** Starting state of every existing owner touched by `steps`, recorded once. */
  owners: PlannedOwnerBefore[];
  blockers: SendBlocker[];
  transferMode: 'full';
  portalMatchesBase: boolean;
}

/** Options accepted by {@link planCloudSteps}. */
export interface PlanCloudStepsOptions {
  latestWriterStatus?: string | null;
  blankLevel?: string;
  vocab?: PortalVocabulary;
  /** Last verified Tracker intent used as base Tracker when `base.tracker` is `null`. */
  lastVerifiedTracker?: TrackerIntent | null;
  /** Resolved single Tracker target from {@link resolveTrackerTarget}. */
  trackerTarget?: TrackerIntent | null;
  /** Portal-only owner and device notes carried from previous unfinished operations. */
  carriedNotes?: CarriedNotes | null;
  /**
   * True on the second planning pass after `mergeCardNotes` filled in `preflight` owners.
   * When true, any delete of a card whose note is still `null` (unreadable) is refused before writes.
   */
  cardNotesLoaded?: boolean;
}

const APB_SETTING_KEYS: readonly string[] = [
  'apbMode',
  'apbRelaysIn',
  'apbRelaysOut',
  'apbCounterEvery',
  'apbCounterReset',
  'apbResyncAll',
  'apbResyncList',
  'apbScheduleEnabled',
  'apbScheduleDays',
  'apbScheduleTime',
];

const SYS_INFO_SETTING_KEYS: readonly string[] = [
  'talkTime',
  'outsideLineDigit',
  'relayPostalSwitch',
  'relayRotaryDial9',
  ...[0, 1, 2].flatMap((r) => [
    `relay${r}ToneMomentary`,
    `relay${r}ToneHold`,
    `relay${r}ToneRelease`,
    `relay${r}ToneHold1Hr`,
    `relay${r}EntryCodeRangeFrom`,
    `relay${r}EntryCodeRangeTo`,
  ]),
];

function emittedKeysForStep(step: CloudStep): string[] {
  switch (step.kind) {
    case 'update_facility_codes':
      return ['facilityEnabled', ...step.config.codes.map((c) => `facilityCode${c.index}`)];
    case 'update_holidays':
      return ['holidaysForSecurity', ...step.config.holidays.map((h) => `holiday${h.seq}`)];
    case 'update_hold_open': {
      const idx = HOLD_OPEN_SLOT_IDS.indexOf(step.slot.slot);
      const label = idx >= 0 ? HOLD_OPEN_LABELS[idx] : undefined;
      if (!label) return [];
      return [
        `holdOpen${label}Begin`,
        `holdOpen${label}End`,
        `holdOpen${label}Days`,
        ...Object.keys(step.slot.relays).map((r) => `holdOpenRelay${r}`),
      ];
    }
    case 'update_security_level': {
      const k = `sec${Number(step.config.level)}tz${step.config.timeZone}`;
      return [`${k}Begin`, `${k}End`, `${k}Days`, `${k}Relays`, `${k}Floors`];
    }
    case 'update_elevator_references':
      return step.references.flatMap((ref) => [
        `elevator${ref.index}Elevators`,
        `elevator${ref.index}Time`,
      ]);
    case 'update_relay_elevator':
      return Object.keys(step.config.matrix).map((relay) => `relay${relay}Elevators`);
    case 'update_anti_pass_back':
      return [...APB_SETTING_KEYS];
    case 'add_device':
    case 'add_resident':
    case 'add_vendor':
    case 'delete_device':
    case 'delete_resident':
    case 'delete_vendor':
    case 'update_relays':
    case 'update_resident':
    case 'update_system_info':
    case 'update_system_message':
    case 'update_vendor':
      return [];
  }
}

function decodeSubsetSettings(
  portal: PortalContent,
  keys: readonly string[],
  vocab: PortalVocabulary,
): Record<string, string> {
  const settings: Record<string, string> = {};
  for (const key of keys) {
    const read = CODEC_BY_KEY.get(key)?.readPortal(portal, vocab);
    if (read?.status === 'value') settings[key] = read.value;
  }
  return settings;
}

/**
 * Validates every value emitted by every planned step (including full-form fields) against
 * `cannotWrite` and directory invariants before any portal write is dispatched.
 */
export function validatePlannedSteps(
  steps: readonly CloudStep[],
  portal: PortalContent,
  working: CloudState,
  vocab: PortalVocabulary = PORTAL_LABELS,
  options?: { cardNotesLoaded?: boolean },
): SendBlocker[] {
  const out: SendBlocker[] = [];
  if (vocab.blankSecurityLevel !== null && !hasValidBlankSecurityLevel(vocab)) {
    out.push(invalidBlankSecurityLevelBlocker());
  }
  let runningPortal = portal;
  const padWidth = working.dirDigits ?? 3;
  const checkCardNotes = options?.cardNotesLoaded === true;

  const checkKey = (
    key: string,
    targetPortal: PortalContent,
    nextPortal: PortalContent,
    nextSettings: Readonly<Record<string, string>>,
  ) => {
    const codec = CODEC_BY_KEY.get(key);
    if (!codec) return;
    const read = codec.readPortal(nextPortal, vocab);
    if (read.status === 'unknown') {
      out.push(gateBlocker('SEND_UNSUPPORTED_DK_CLOUD', read.reason));
      return;
    }
    if (read.status === 'absent') {
      out.push(gateBlocker('SEND_UNSUPPORTED_DK_CLOUD', `${key} is absent on the portal`));
      return;
    }
    const err = codec.cannotWrite(read.value, targetPortal, nextSettings, vocab);
    if (err) out.push(gateBlocker('SEND_UNSUPPORTED_DK_CLOUD', err));
  };

  for (const step of steps) {
    let nextPortal: PortalContent;
    try {
      nextPortal = applyStepToPortal(runningPortal, step);
    } catch (err) {
      out.push(
        gateBlocker(
          'SEND_UNSUPPORTED_DK_CLOUD',
          err instanceof Error ? err.message : `${step.stepId} cannot be applied`,
        ),
      );
      continue;
    }

    if (checkCardNotes && step.kind === 'delete_device') {
      const targetNorm = normalizeDirectoryCode(step.directoryCode, padWidth);
      const ownerRow =
        step.tab === 'resident'
          ? runningPortal.residents.find(
              (r) => normalizeDirectoryCode(r.directoryCode, padWidth) === targetNorm,
            )
          : runningPortal.vendors.find(
              (v) => normalizeDirectoryCode(v.directoryCode, padWidth) === targetNorm,
            );
      const cards = ownerRow?.cards ?? [];
      if (cards.some((c) => c.device === step.device && c.notes === null)) {
        out.push(cardNotesUnreadableBlocker(step.tab));
      }
    } else if (
      checkCardNotes &&
      (step.kind === 'delete_resident' || step.kind === 'delete_vendor')
    ) {
      const tab = step.kind === 'delete_resident' ? 'resident' : 'vendor';
      const targetNorm = normalizeDirectoryCode(step.directoryCode, padWidth);
      const ownerRow =
        tab === 'resident'
          ? runningPortal.residents.find(
              (r) => normalizeDirectoryCode(r.directoryCode, padWidth) === targetNorm,
            )
          : runningPortal.vendors.find(
              (v) => normalizeDirectoryCode(v.directoryCode, padWidth) === targetNorm,
            );
      if (ownerRow?.cards.some((c) => c.notes === null)) {
        out.push(cardNotesUnreadableBlocker(tab));
      }
    } else if (step.kind === 'add_device') {
      // Adding a card clicks the owner's Save button, saving the entire owner form.
      const norm = normalizeDirectoryCode(step.directoryCode, padWidth);
      const ownerRow =
        step.tab === 'resident'
          ? nextPortal.residents.find(
              (r) => normalizeDirectoryCode(r.directoryCode, padWidth) === norm,
            )
          : nextPortal.vendors.find(
              (v) => normalizeDirectoryCode(v.directoryCode, padWidth) === norm,
            );
      const workEntry = working.entries[norm];
      if (vocab.blankSecurityLevel === null) {
        if (workEntry?.securityLevel === '' || ownerRow?.securityLevel.trim() === '') {
          out.push(blankSecurityLevelBlocker(norm));
        }
      } else if (
        hasValidBlankSecurityLevel(vocab) &&
        workEntry?.securityLevel === '' &&
        ownerRow !== undefined &&
        ownerRow.securityLevel !== encodeSecurityLevelForPortal('', vocab)
      ) {
        out.push(
          gateBlocker(
            'CLOUD_BLANK_SECURITY_LEVEL_UNSUPPORTED',
            `a card add on directory code ${norm} whose portal security level does not match the configured blank-level label`,
          ),
        );
      }
    } else if (step.kind === 'add_resident' || step.kind === 'update_resident') {
      const code =
        step.data.directoryCode ?? (step.kind === 'update_resident' ? step.directoryCode : '');
      const norm = normalizeDirectoryCode(code, padWidth);
      if (step.data.securityLevel?.trim() === '' && vocab.blankSecurityLevel === null) {
        out.push(blankSecurityLevelBlocker(norm));
      }
    } else if (step.kind === 'add_vendor' || step.kind === 'update_vendor') {
      const code =
        step.data.directoryCode ?? (step.kind === 'update_vendor' ? step.directoryCode : '');
      const norm = normalizeDirectoryCode(code, padWidth);
      const entry = working.entries[norm];
      if (entry && (entry.phone !== '' || entry.areaCode !== '')) {
        out.push(
          gateBlocker('CLOUD_VENDOR_FIELD_UNSUPPORTED', `phone or area code on vendor ${norm}`),
        );
      }
      if (step.data.securityLevel?.trim() === '' && vocab.blankSecurityLevel === null) {
        out.push(blankSecurityLevelBlocker(norm));
      }
    } else if (step.kind === 'update_system_message') {
      if (step.config.mode !== 'Single Line') {
        out.push(gateBlocker('SEND_UNSUPPORTED_DK_CLOUD', 'portal is in 8 Line mode'));
        continue;
      }
      if (step.config.singleLineMessage !== undefined) {
        const err = cannotWriteSetting(
          'systemMessage',
          step.config.singleLineMessage,
          runningPortal,
          working.settings,
          vocab,
        );
        if (err) out.push(gateBlocker('SEND_UNSUPPORTED_DK_CLOUD', err));
      }
      if (step.config.singleLineInstructions !== undefined) {
        const err = cannotWriteSetting(
          'systemInstruction',
          step.config.singleLineInstructions,
          runningPortal,
          working.settings,
          vocab,
        );
        if (err) out.push(gateBlocker('SEND_UNSUPPORTED_DK_CLOUD', err));
      }
    } else if (step.kind === 'update_relays') {
      for (const r of step.relays) {
        if (r.time === undefined) continue;
        const trimmed = r.time.trim();
        if (!/^\d{1,3}$/.test(trimmed)) {
          out.push(gateBlocker('SEND_UNSUPPORTED_DK_CLOUD', `unreadable relay ${r.index} time`));
          continue;
        }
        const err = cannotWriteSetting(
          `relay${r.index}Time`,
          String(Number(trimmed)),
          runningPortal,
          working.settings,
          vocab,
        );
        if (err) out.push(gateBlocker('SEND_UNSUPPORTED_DK_CLOUD', err));
      }
    } else if (step.kind === 'update_system_info') {
      if (
        step.data.areaCodes !== undefined &&
        !runningPortal.systemInfo.areaCodesOptions.includes(step.data.areaCodes)
      ) {
        out.push(
          gateBlocker(
            'SEND_UNSUPPORTED_DK_CLOUD',
            'areaCodeMode option is not available on this gate',
          ),
        );
      }
      const nextSettings = decodeSubsetSettings(nextPortal, SYS_INFO_SETTING_KEYS, vocab);
      const beforeSettings = decodeSubsetSettings(runningPortal, SYS_INFO_SETTING_KEYS, vocab);
      for (const key of SYS_INFO_SETTING_KEYS) {
        const codec = CODEC_BY_KEY.get(key);
        if (!codec) continue;
        const afterRead = codec.readPortal(nextPortal, vocab);
        if (afterRead.status === 'unknown') {
          out.push(gateBlocker('SEND_UNSUPPORTED_DK_CLOUD', afterRead.reason));
          continue;
        }
        if (afterRead.status === 'value' && afterRead.value !== (beforeSettings[key] ?? '')) {
          checkKey(key, runningPortal, nextPortal, nextSettings);
        }
      }
    } else {
      const keys = emittedKeysForStep(step);
      if (keys.length > 0) {
        const nextSettings = decodeSubsetSettings(nextPortal, keys, vocab);
        for (const key of keys) {
          checkKey(key, runningPortal, nextPortal, nextSettings);
        }
        if (
          step.kind === 'update_anti_pass_back' &&
          nextSettings.apbResyncAll === 'Yes' &&
          (nextSettings.apbResyncList ?? '') !== ''
        ) {
          out.push(gateBlocker('CLOUD_APB_EXCLUSIVE', 'both APB Re-Sync All and Re-Sync List'));
        }
      }
    }
    runningPortal = nextPortal;
  }
  return out;
}

/**
 * Computes ordered DK Cloud mutation steps from `(base, working, portal)` with typed,
 * form-matched `expectedBefore` state chained through {@link applyStepToPortal}.
 * Tracker enable steps run before relay-bearing screens and disable steps run after them
 * so no other screen's expected state goes stale.
 */
export function planCloudSteps(
  base: CloudState,
  working: CloudState,
  portal: PortalContent,
  options: PlanCloudStepsOptions = {},
): CloudStepPlanResult {
  const vocab = options.vocab ?? PORTAL_LABELS;
  const targetTracker =
    options.trackerTarget !== undefined ? options.trackerTarget : working.tracker;
  const blockers = cloudPortalSendBlockers(base, working, portal, vocab, targetTracker);
  const zeroRow = classifyPortalZeroRow(portal, base.unassignedCards, {
    baseEntries: base.entries,
    workingEntries: working.entries,
  });
  const portalState = projectPortalState(portal, {
    dirDigits: working.dirDigits ?? undefined,
    blankLevel: options.blankLevel ?? working.defaultAccess?.securityLevel,
    baseUnassignedCards: base.unassignedCards,
    vocab,
  });
  const unknownPortal = collectUnknownPortalFields(base, working, portal, portalState, vocab);
  if (unknownPortal.length > 0) {
    blockers.push(portalRepairBlocker(unknownPortal));
  }
  if (portalState.directoryIssues.length > 0) {
    blockers.push(gateBlocker('CLOUD_DIRECTORY_CONFLICT', 'blank or duplicate directory codes'));
  }

  const baseForCompare =
    options.lastVerifiedTracker !== undefined && base.tracker === null
      ? { ...base, tracker: options.lastVerifiedTracker }
      : base;
  const portalMatchesBase =
    portalState.directoryIssues.length === 0 &&
    unknownPortal.length === 0 &&
    compareStates(baseForCompare, portalState, 'portal').length === 0 &&
    sameMultiset(baseForCompare.unassignedCards, portalState.unassignedCards);
  const transferMode = 'full' as const;

  if (blockers.length > 0) {
    return { steps: [], owners: [], blockers, transferMode, portalMatchesBase };
  }

  let seq = 0;
  const nextId = (prefix: string): string => `${prefix}_${++seq}`;
  const steps: CloudStep[] = [];

  // 1–3: Directory & devices (raw code addressing, starting owner states sent once via `owners`).
  // ownerUpdates run before ownerAdds (an update can free an entry code for a new person),
  // and both run before deviceAdds (adding a card saves the entire owner form).
  const dir = buildDirectorySteps(
    working,
    portalState,
    portal,
    vocab,
    nextId,
    options.carriedNotes,
    zeroRow,
  );
  steps.push(
    ...dir.deviceDeletes,
    ...dir.ownerDeletes,
    ...dir.ownerUpdates,
    ...dir.ownerAdds,
    ...dir.deviceAdds,
  );

  // 4: Non-relay SysInfo patch first (keeps talkTime/areaCodes ahead of sys_tracker).
  let runningPortal = portal;
  const sysInfoPatch = buildSysInfoPatch(working, portal, portalState, vocab);
  if (sysInfoPatch) {
    const step: CloudStep = {
      stepId: nextId('sys_info'),
      kind: 'update_system_info',
      data: sysInfoPatch,
      expectedBefore: structuredClone(runningPortal.systemInfo),
    };
    steps.push(step);
    runningPortal = applyStepToPortal(runningPortal, step);
  }

  // 5: Tracker enable-only steps before every relay-bearing step (TZ4 included).
  // While master Tracker is off, child flags are unknown — turning master on sets both explicitly.
  const turningMasterOff =
    targetTracker !== null && runningPortal.systemInfo.trackerEnabled && !targetTracker.enabled;
  const turningMasterOn =
    targetTracker !== null && !runningPortal.systemInfo.trackerEnabled && targetTracker.enabled;
  let trackerToggled = false;
  let childrenWereHidden = false;
  if (turningMasterOn && targetTracker !== null) {
    const step: CloudStep = {
      stepId: nextId('sys_tracker'),
      kind: 'update_system_info',
      data: { trackerEnabled: true },
      expectedBefore: structuredClone(runningPortal.systemInfo),
    };
    steps.push(step);
    runningPortal = applyStepToPortal(runningPortal, step);
    trackerToggled = true;
    childrenWereHidden = true;
  }
  if (childrenWereHidden && targetTracker !== null) {
    const wantR1 = (working.settings.relay1Time ?? '0').padStart(2, '0');
    const wantR2 = (working.settings.relay2Time ?? '0').padStart(2, '0');
    const step: CloudStep = {
      stepId: nextId('relays_tracker'),
      kind: 'update_relays',
      relays: [
        { index: 1, time: wantR1 },
        { index: 2, time: wantR2 },
      ],
      options: { tracker1Enabled: targetTracker.tracker1, tracker2Enabled: targetTracker.tracker2 },
      expectedBefore: toRelaysExpectedBefore(runningPortal.relaysConfig, {
        omitAvailability: true,
        omitChildFlags: true,
        omitTimes: [1, 2],
      }),
    };
    steps.push(step);
    runningPortal = applyStepToPortal(runningPortal, step);
  } else {
    const t1Enable =
      targetTracker !== null &&
      targetTracker.enabled &&
      targetTracker.tracker1 &&
      !runningPortal.relaysConfig.tracker1Enabled;
    const t2Enable =
      targetTracker !== null &&
      targetTracker.enabled &&
      targetTracker.tracker2 &&
      !runningPortal.relaysConfig.tracker2Enabled;
    if (t1Enable || t2Enable) {
      const tOptions: { tracker1Enabled?: boolean; tracker2Enabled?: boolean } = {};
      const relays: Array<{ index: number; time: string }> = [];
      const omitTimes: number[] = [];
      if (t1Enable) {
        tOptions.tracker1Enabled = true;
        relays.push({ index: 1, time: (working.settings.relay1Time ?? '0').padStart(2, '0') });
        omitTimes.push(1);
      }
      if (t2Enable) {
        tOptions.tracker2Enabled = true;
        relays.push({ index: 2, time: (working.settings.relay2Time ?? '0').padStart(2, '0') });
        omitTimes.push(2);
      }
      const step: CloudStep = {
        stepId: nextId('relays_tracker'),
        kind: 'update_relays',
        relays,
        options: tOptions,
        expectedBefore: toRelaysExpectedBefore(runningPortal.relaysConfig, {
          omitAvailability: trackerToggled,
          omitTimes,
        }),
      };
      steps.push(step);
      runningPortal = applyStepToPortal(runningPortal, step);
      trackerToggled = true;
    }
  }

  // Any relay 3..18 range toggled in step 5 may appear/disappear on step 6 screens.
  const step5Ranges = computeToggledTrackerRanges(steps);
  const tagRanges = <T extends CloudStep>(step: T): T =>
    step5Ranges.length > 0 &&
    (step.kind === 'update_hold_open' ||
      step.kind === 'update_security_level' ||
      step.kind === 'update_anti_pass_back' ||
      step.kind === 'update_relay_elevator')
      ? { ...step, toggledTrackerRanges: step5Ranges }
      : step;

  // 6: Holiday toggle (before TZ4) and every relay-bearing / non-Tracker screen save.
  const holidayPlan = buildHolidayStepConfig(working, portal, vocab);
  if (holidayPlan.toggleChanged) {
    const holidayStep: CloudStep = {
      stepId: nextId('holidays'),
      kind: 'update_holidays',
      config: holidayPlan.config,
      expectedBefore: structuredClone(portal.holidays),
    };
    steps.push(holidayStep);
    runningPortal = applyStepToPortal(runningPortal, holidayStep);
  }
  const secSteps = buildSecurityLevelSteps(working, runningPortal, vocab, nextId);
  steps.push(...secSteps.tz4.map(tagRanges));
  if (!holidayPlan.toggleChanged && holidayPlan.anyChanged) {
    steps.push({
      stepId: nextId('holidays'),
      kind: 'update_holidays',
      config: holidayPlan.config,
      expectedBefore: structuredClone(portal.holidays),
    });
  }
  const facilityStep = buildFacilityCodesStep(working, portal, vocab, nextId);
  if (facilityStep) steps.push(facilityStep);
  steps.push(...buildHoldOpenSteps(working, portal, vocab, nextId).map(tagRanges));
  steps.push(...secSteps.other.map(tagRanges));
  const elevRefStep = buildElevatorRefsStep(working, portal, vocab, nextId);
  if (elevRefStep) steps.push(elevRefStep);
  const relayElevStep = buildRelayElevatorStep(working, portal, vocab, nextId);
  if (relayElevStep) steps.push(tagRanges(relayElevStep));
  const sysMsgStep = buildSystemMessageStep(working, portal, vocab, nextId);
  if (sysMsgStep) steps.push(sysMsgStep);
  const apbStep = buildAntiPassBackStep(working, portal, nextId, vocab);
  if (apbStep) steps.push(tagRanges(apbStep));

  // 7: Tracker disable-only steps first, then relay strike times (master-off matches board branch).
  if (turningMasterOff) {
    const step: CloudStep = {
      stepId: nextId('sys_tracker'),
      kind: 'update_system_info',
      data: { trackerEnabled: false },
      expectedBefore: structuredClone(runningPortal.systemInfo),
    };
    steps.push(step);
    runningPortal = applyStepToPortal(runningPortal, step);
    trackerToggled = true;
  } else {
    const t1Disable =
      !childrenWereHidden &&
      targetTracker !== null &&
      targetTracker.enabled &&
      !targetTracker.tracker1 &&
      runningPortal.relaysConfig.tracker1Enabled;
    const t2Disable =
      !childrenWereHidden &&
      targetTracker !== null &&
      targetTracker.enabled &&
      !targetTracker.tracker2 &&
      runningPortal.relaysConfig.tracker2Enabled;
    if (t1Disable || t2Disable) {
      const tOptions: { tracker1Enabled?: boolean; tracker2Enabled?: boolean } = {};
      if (t1Disable) tOptions.tracker1Enabled = false;
      if (t2Disable) tOptions.tracker2Enabled = false;
      const step: CloudStep = {
        stepId: nextId('relays_tracker'),
        kind: 'update_relays',
        relays: [],
        options: tOptions,
        expectedBefore: toRelaysExpectedBefore(runningPortal.relaysConfig, {
          omitAvailability: trackerToggled,
        }),
      };
      steps.push(step);
      runningPortal = applyStepToPortal(runningPortal, step);
      trackerToggled = true;
    }
  }
  const relayEdits: Array<{ index: number; time: string }> = [];
  for (const relay of [0, 1, 2] as const) {
    const key = `relay${relay}Time`;
    if (settingDiffersOnPortal(key, working.settings, runningPortal, vocab)) {
      relayEdits.push({ index: relay, time: (working.settings[key] ?? '').padStart(2, '0') });
    }
  }
  if (relayEdits.length > 0) {
    steps.push({
      stepId: nextId('relays_time'),
      kind: 'update_relays',
      relays: relayEdits,
      expectedBefore: toRelaysExpectedBefore(runningPortal.relaysConfig, {
        omitAvailability: trackerToggled,
      }),
    });
  }

  const writeBlockers = validatePlannedSteps(steps, portal, working, vocab, {
    cardNotesLoaded: options.cardNotesLoaded,
  });
  if (writeBlockers.length > 0) {
    return { steps: [], owners: [], blockers: writeBlockers, transferMode, portalMatchesBase };
  }
  return { steps, owners: dir.owners, blockers: [], transferMode, portalMatchesBase };
}

/** Result of comparing a post-apply portal projection or pulled board image against frozen intent. */
export interface CloudVerifyResult {
  ok: boolean;
  reason?: string;
  conflicts: CloudConflictItem[];
}

const EXCLUDED_TOP_LEVEL_KEYS = new Set<string>(PORTAL_POST_APPLY_EXCLUDED_FIELDS.fetchedAt.fields);
const EXCLUDED_ADDED_OWNER_KEYS = new Set<string>(
  PORTAL_POST_APPLY_EXCLUDED_FIELDS.addedOwnerId.fields,
);
const EXCLUDED_CARD_SUMMARY_KEYS = new Set<string>(
  PORTAL_POST_APPLY_EXCLUDED_FIELDS.ownerCardSummary.fields,
);
const EXCLUDED_REVEALED_RELAY_KEYS = new Set<string>(
  PORTAL_POST_APPLY_EXCLUDED_FIELDS.revealedExpansionRelayMeta.fields,
);
const EXCLUDED_RELAY_HOLD_OPEN_KEYS = new Set<string>(
  PORTAL_POST_APPLY_EXCLUDED_FIELDS.relayHoldOpenIndicator.fields,
);

function toObjectEntries(value: object): Map<string, unknown> {
  return new Map(Object.entries(value));
}

function deepDiffValue(expected: unknown, actual: unknown, path: string, out: string[]): void {
  if (expected === actual || Object.is(expected, actual)) return;
  if (typeof expected !== typeof actual || expected === null || actual === null) {
    out.push(path);
    return;
  }
  if (Array.isArray(expected) || Array.isArray(actual)) {
    if (!Array.isArray(expected) || !Array.isArray(actual) || expected.length !== actual.length) {
      out.push(path);
      return;
    }
    for (let i = 0; i < expected.length; i++) {
      deepDiffValue(expected[i], actual[i], `${path}[${i}]`, out);
    }
    return;
  }
  if (typeof expected === 'object' && typeof actual === 'object') {
    const expEntries = Object.entries(expected);
    for (let i = 0; i < expEntries.length; i++) {
      const pair = expEntries[i];
      if (!pair) continue;
      const key = pair[0];
      const actVal: unknown = Object.hasOwn(actual, key) ? Reflect.get(actual, key) : undefined;
      deepDiffValue(pair[1], actVal, `${path}.${key}`, out);
    }
    const actKeys = Object.keys(actual);
    for (let i = 0; i < actKeys.length; i++) {
      const key = actKeys[i];
      if (key !== undefined && !Object.hasOwn(expected, key)) out.push(`${path}.${key}`);
    }
    return;
  }
  out.push(path);
}

/**
 * Compares post-apply card multisets: every concrete (non-null) expected note must match
 * an exact equal string in `actualCards` (`null` is never accepted for a known expected note).
 * Only genuinely unknown (`notes: null`) expected entries act as wildcards.
 */
function cardsMatchForPostApply(
  expectedCards: readonly PortalCard[],
  actualCards: readonly PortalCard[],
): boolean {
  if (expectedCards.length !== actualCards.length) return false;
  const group = (cards: readonly PortalCard[]) => {
    const map = new Map<string, Array<string | null>>();
    for (const c of cards) {
      const list = map.get(c.device) ?? [];
      list.push(c.notes);
      map.set(c.device, list);
    }
    return map;
  };
  const expMap = group(expectedCards);
  const actMap = group(actualCards);
  if (expMap.size !== actMap.size) return false;
  for (const [device, expNotes] of expMap) {
    const actNotes = actMap.get(device);
    if (!actNotes || actNotes.length !== expNotes.length) return false;
    const concrete = expNotes.filter((n): n is string => n !== null);
    const pool = [...actNotes];
    for (const expNote of concrete) {
      const exactIdx = pool.indexOf(expNote);
      if (exactIdx < 0) return false;
      pool.splice(exactIdx, 1);
    }
  }
  return true;
}

function diffOwnerList(
  expectedRows: ReadonlyArray<Resident | Vendor>,
  actualRows: ReadonlyArray<Resident | Vendor>,
  tab: 'resident' | 'vendor',
  addedCodes: ReadonlySet<string>,
  cardChangedCodes: ReadonlySet<string>,
  dirDigits: number,
  out: CloudConflictItem[],
): void {
  const label = tab === 'resident' ? 'residents' : 'vendors';
  const expByNorm = new Map(
    expectedRows.map((r) => [normalizeDirectoryCode(r.directoryCode, dirDigits), r]),
  );
  const actByNorm = new Map(
    actualRows.map((r) => [normalizeDirectoryCode(r.directoryCode, dirDigits), r]),
  );
  if (expByNorm.size !== expectedRows.length || actByNorm.size !== actualRows.length) {
    out.push({ kind: tab, fields: [label] });
    return;
  }
  const allNorms = new Set([...expByNorm.keys(), ...actByNorm.keys()]);
  for (const norm of [...allNorms].sort()) {
    const exp = expByNorm.get(norm);
    const act = actByNorm.get(norm);
    if (!exp || !act) {
      out.push({ kind: tab, directoryCode: norm, fields: [tab] });
      continue;
    }
    const isAdded = addedCodes.has(norm);
    const cardsChanged = isAdded || cardChangedCodes.has(norm);
    const expMap = toObjectEntries(exp);
    const actMap = toObjectEntries(act);
    const ownerFields: string[] = [];
    for (const key of new Set([...expMap.keys(), ...actMap.keys()])) {
      if (isAdded && EXCLUDED_ADDED_OWNER_KEYS.has(key)) continue;
      if (cardsChanged && EXCLUDED_CARD_SUMMARY_KEYS.has(key)) continue;
      if (key === 'directoryCode' && isAdded) {
        if (
          normalizeDirectoryCode(exp.directoryCode, dirDigits) !==
          normalizeDirectoryCode(act.directoryCode, dirDigits)
        ) {
          ownerFields.push('directoryCode');
        }
        continue;
      }
      if (key === 'cards') {
        if (!cardsMatchForPostApply(exp.cards, act.cards)) {
          ownerFields.push('cards');
        }
        continue;
      }
      deepDiffValue(expMap.get(key), actMap.get(key), key, ownerFields);
    }
    if (ownerFields.length > 0) {
      out.push({ kind: tab, directoryCode: norm, fields: ownerFields.sort() });
    }
  }
}

function diffRelaysConfig(
  expected: PortalContent['relaysConfig'],
  actual: PortalContent['relaysConfig'],
  revealedRelayIndices: ReadonlySet<number>,
  out: string[],
  bothMastersOff = false,
): void {
  const expMap = toObjectEntries(expected);
  const actMap = toObjectEntries(actual);
  for (const key of new Set([...expMap.keys(), ...actMap.keys()])) {
    if (key !== 'relays') {
      if (bothMastersOff && (key === 'tracker1Enabled' || key === 'tracker2Enabled')) continue;
      deepDiffValue(expMap.get(key), actMap.get(key), `relaysConfig.${key}`, out);
      continue;
    }
    if (expected.relays.length !== actual.relays.length) {
      out.push('relaysConfig.relays');
      continue;
    }
    for (let i = 0; i < expected.relays.length; i++) {
      const expRelay = expected.relays[i];
      const actRelay = actual.relays[i];
      if (!expRelay || !actRelay) {
        out.push(`relaysConfig.relays[${i}]`);
        continue;
      }
      const isRevealed =
        revealedRelayIndices.has(expRelay.index) && expRelay.index === actRelay.index;
      const rExp = toObjectEntries(expRelay);
      const rAct = toObjectEntries(actRelay);
      for (const rKey of new Set([...rExp.keys(), ...rAct.keys()])) {
        // Derived holdOpen indicators on Relays.aspx are always excluded.
        if (EXCLUDED_RELAY_HOLD_OPEN_KEYS.has(rKey)) continue;
        if (isRevealed && EXCLUDED_REVEALED_RELAY_KEYS.has(rKey)) continue;
        deepDiffValue(rExp.get(rKey), rAct.get(rKey), `relaysConfig.relays[${i}].${rKey}`, out);
      }
    }
  }
}

/**
 * Returns every expansion relay range toggled in `stepPlan` (either direction, including
 * master Tracker on/off which can affect both child ranges).
 */
export function computeToggledTrackerRanges(stepPlan: readonly CloudStep[]): TrackerRange[] {
  let t1 = false;
  let t2 = false;
  for (const step of stepPlan) {
    if (step.kind === 'update_system_info' && step.data.trackerEnabled !== undefined) {
      t1 = true;
      t2 = true;
    } else if (step.kind === 'update_relays' && step.options) {
      if (step.options.tracker1Enabled !== undefined) t1 = true;
      if (step.options.tracker2Enabled !== undefined) t2 = true;
    }
  }
  const out: TrackerRange[] = [];
  if (t1) out.push('tracker1');
  if (t2) out.push('tracker2');
  return out;
}

/**
 * Single rule for both directions: returns `true` when `relayKey` (`3..10` for
 * Tracker 2, `11..18` for Tracker 1) falls inside a range toggled by this plan and exists
 * on only one of the two maps. Keys present on both sides remain strictly compared.
 */
export function isOneSidedTrackerRelayKey(
  relayKey: string,
  hasA: boolean,
  hasB: boolean,
  toggledRanges: readonly TrackerRange[],
): boolean {
  if (hasA === hasB || toggledRanges.length === 0) return false;
  const idx = Number(relayKey);
  if (!Number.isInteger(idx)) return false;
  return (
    (toggledRanges.includes('tracker2') && idx >= 3 && idx <= 10) ||
    (toggledRanges.includes('tracker1') && idx >= 11 && idx <= 18)
  );
}

function computeRevealedRelayIndices(
  preflightPortal: PortalContent | null | undefined,
  stepPlan: readonly CloudStep[],
): Set<number> {
  const revealed = new Set<number>();
  if (!preflightPortal) return revealed;
  let enabledT1 = false;
  let enabledT2 = false;
  for (const step of stepPlan) {
    if (step.kind !== 'update_relays') continue;
    if (step.options?.tracker1Enabled === true) enabledT1 = true;
    if (step.options?.tracker2Enabled === true) enabledT2 = true;
  }
  const preIndices = new Set(preflightPortal.relaysConfig.relays.map((r) => r.index));
  if (enabledT2) {
    for (let idx = 3; idx <= 10; idx++) {
      if (!preIndices.has(idx)) revealed.add(idx);
    }
  }
  if (enabledT1) {
    for (let idx = 11; idx <= 18; idx++) {
      if (!preIndices.has(idx)) revealed.add(idx);
    }
  }
  return revealed;
}

function diffRelayBooleanMap(
  expMap: Readonly<Record<string, boolean>>,
  actMap: Readonly<Record<string, boolean>>,
  toggledRanges: readonly TrackerRange[],
  path: string,
  out: string[],
): void {
  for (const k of new Set([...Object.keys(expMap), ...Object.keys(actMap)])) {
    if (
      isOneSidedTrackerRelayKey(
        k,
        Object.hasOwn(expMap, k),
        Object.hasOwn(actMap, k),
        toggledRanges,
      )
    ) {
      continue;
    }
    deepDiffValue(expMap[k], actMap[k], `${path}.${k}`, out);
  }
}

function diffPortalProjection(
  expected: PortalContent,
  actual: PortalContent,
  stepPlan: readonly CloudStep[],
  dirDigits: number,
  preflightPortal?: PortalContent | null,
): CloudConflictItem[] {
  const addedCodes = new Set<string>();
  const cardChangedCodes = new Set<string>();
  for (const step of stepPlan) {
    if (step.kind === 'add_resident' || step.kind === 'add_vendor') {
      const code = normalizeDirectoryCode(step.data.directoryCode ?? '', dirDigits);
      addedCodes.add(code);
      cardChangedCodes.add(code);
    } else if (step.kind === 'add_device' || step.kind === 'delete_device') {
      cardChangedCodes.add(normalizeDirectoryCode(step.directoryCode, dirDigits));
    }
  }
  const toggledRanges = computeToggledTrackerRanges(stepPlan);
  const revealedRelayIndices = computeRevealedRelayIndices(preflightPortal, stepPlan);
  const hasTrackerToggle = toggledRanges.length > 0;
  const ownerConflicts: CloudConflictItem[] = [];
  const diffs: string[] = [];
  const expMap = toObjectEntries(expected);
  const actMap = toObjectEntries(actual);
  for (const key of new Set([...expMap.keys(), ...actMap.keys()])) {
    if (EXCLUDED_TOP_LEVEL_KEYS.has(key)) continue;
    if (key === 'residents') {
      diffOwnerList(
        expected.residents,
        actual.residents,
        'resident',
        addedCodes,
        cardChangedCodes,
        dirDigits,
        ownerConflicts,
      );
      continue;
    }
    if (key === 'vendors') {
      diffOwnerList(
        expected.vendors,
        actual.vendors,
        'vendor',
        addedCodes,
        cardChangedCodes,
        dirDigits,
        ownerConflicts,
      );
      continue;
    }
    if (key === 'relaysConfig') {
      const bothMastersOff =
        !expected.systemInfo.trackerEnabled && !actual.systemInfo.trackerEnabled;
      diffRelaysConfig(
        expected.relaysConfig,
        actual.relaysConfig,
        revealedRelayIndices,
        diffs,
        bothMastersOff,
      );
      continue;
    }
    // Relay 3..18 controls that appear or disappear after a Tracker toggle are judged
    // by compareStates against the board, not by exact diffPortalProjection.
    if (
      hasTrackerToggle &&
      key === 'holdOpen' &&
      expected.holdOpen.length === actual.holdOpen.length
    ) {
      if (expected.holdOpen === actual.holdOpen) continue;
      for (let i = 0; i < expected.holdOpen.length; i++) {
        const eh = expected.holdOpen[i];
        const ah = actual.holdOpen[i];
        if (!eh || !ah || eh === ah) continue;
        deepDiffValue(eh.slot, ah.slot, `holdOpen[${i}].slot`, diffs);
        deepDiffValue(eh.beginTime, ah.beginTime, `holdOpen[${i}].beginTime`, diffs);
        deepDiffValue(eh.endTime, ah.endTime, `holdOpen[${i}].endTime`, diffs);
        deepDiffValue(eh.days, ah.days, `holdOpen[${i}].days`, diffs);
        diffRelayBooleanMap(eh.relays, ah.relays, toggledRanges, `holdOpen[${i}].relays`, diffs);
      }
      continue;
    }
    if (hasTrackerToggle && key === 'securityLevels') {
      if (expected.securityLevels === actual.securityLevels) continue;
      for (const sk of new Set([
        ...Object.keys(expected.securityLevels),
        ...Object.keys(actual.securityLevels),
      ])) {
        const es = expected.securityLevels[sk];
        const as = actual.securityLevels[sk];
        if (es === as) continue;
        if (!es || !as) {
          diffs.push(`securityLevels.${sk}`);
          continue;
        }
        deepDiffValue(es.level, as.level, `securityLevels.${sk}.level`, diffs);
        deepDiffValue(es.timeZone, as.timeZone, `securityLevels.${sk}.timeZone`, diffs);
        deepDiffValue(
          es.timeZoneLabel,
          as.timeZoneLabel,
          `securityLevels.${sk}.timeZoneLabel`,
          diffs,
        );
        deepDiffValue(
          es.isHolidayMode,
          as.isHolidayMode,
          `securityLevels.${sk}.isHolidayMode`,
          diffs,
        );
        deepDiffValue(es.description, as.description, `securityLevels.${sk}.description`, diffs);
        deepDiffValue(es.beginTime, as.beginTime, `securityLevels.${sk}.beginTime`, diffs);
        deepDiffValue(es.endTime, as.endTime, `securityLevels.${sk}.endTime`, diffs);
        deepDiffValue(es.days, as.days, `securityLevels.${sk}.days`, diffs);
        deepDiffValue(es.floors, as.floors, `securityLevels.${sk}.floors`, diffs);
        diffRelayBooleanMap(
          es.relays,
          as.relays,
          toggledRanges,
          `securityLevels.${sk}.relays`,
          diffs,
        );
      }
      continue;
    }
    if (hasTrackerToggle && key === 'relayElevator') {
      if (expected.relayElevator === actual.relayElevator) continue;
      const em = expected.relayElevator.matrix;
      const am = actual.relayElevator.matrix;
      for (const rk of new Set([...Object.keys(em), ...Object.keys(am)])) {
        if (
          isOneSidedTrackerRelayKey(rk, Object.hasOwn(em, rk), Object.hasOwn(am, rk), toggledRanges)
        ) {
          continue;
        }
        deepDiffValue(em[Number(rk)], am[Number(rk)], `relayElevator.matrix.${rk}`, diffs);
      }
      continue;
    }
    if (hasTrackerToggle && key === 'antiPassBack') {
      if (expected.antiPassBack === actual.antiPassBack) continue;
      const ea = expected.antiPassBack;
      const aa = actual.antiPassBack;
      for (const ak of new Set([...Object.keys(ea), ...Object.keys(aa)])) {
        if (ak === 'relaysIn') {
          diffRelayBooleanMap(
            ea.relaysIn,
            aa.relaysIn,
            toggledRanges,
            'antiPassBack.relaysIn',
            diffs,
          );
        } else if (ak === 'relaysOut') {
          diffRelayBooleanMap(
            ea.relaysOut,
            aa.relaysOut,
            toggledRanges,
            'antiPassBack.relaysOut',
            diffs,
          );
        } else {
          deepDiffValue(Reflect.get(ea, ak), Reflect.get(aa, ak), `antiPassBack.${ak}`, diffs);
        }
      }
      continue;
    }
    deepDiffValue(expMap.get(key), actMap.get(key), key, diffs);
  }
  if (diffs.length > 0) {
    ownerConflicts.push({ kind: 'setting', fields: diffs.sort() });
  }
  return ownerConflicts;
}

function resolveExpectedPortal(
  stepPlan: readonly CloudStep[],
  expectedPortal: PortalContent | null | undefined,
  preflightPortal: PortalContent | null | undefined,
): PortalContent | null {
  if (expectedPortal) return expectedPortal;
  if (!preflightPortal) return null;
  try {
    return expectedPortalAfter(preflightPortal, stepPlan);
  } catch {
    return null;
  }
}

/**
 * Verifies the post-apply portal projection against the full frozen intent (using
 * `trackerTarget` when resolved) AND, when `preflightPortal` and `stepPlan` are provided,
 * verifies that every projected field equals the preflight portal with exactly `stepPlan`
 * applied.
 */
export function verifyPostApplyIntent(
  frozenWorking: CloudState,
  portalAfter: PortalContent,
  options?: {
    blankLevel?: string;
    vocab?: PortalVocabulary;
    /** Resolved single Tracker target from {@link resolveTrackerTarget}. */
    trackerTarget?: TrackerIntent | null;
    /** Precomputed {@link expectedPortalAfter} result. */
    expectedPortal?: PortalContent | null;
    preflightPortal?: PortalContent | null;
    stepPlan?: readonly CloudStep[] | null;
  },
): CloudVerifyResult {
  const vocab = options?.vocab ?? PORTAL_LABELS;
  const portalState = projectPortalState(portalAfter, {
    dirDigits: frozenWorking.dirDigits ?? undefined,
    blankLevel: options?.blankLevel ?? frozenWorking.defaultAccess?.securityLevel,
    baseUnassignedCards: frozenWorking.unassignedCards,
    vocab,
  });
  if (portalState.directoryIssues.length > 0) {
    return {
      ok: false,
      reason: 'directory_conflict',
      conflicts: portalState.directoryIssues.map((issue) => ({
        kind: issue.tabs[0] ?? 'resident',
        directoryCode: issue.directoryCode,
        fields: ['directoryCode'],
      })),
    };
  }
  if (options?.stepPlan && (options.expectedPortal || options.preflightPortal)) {
    const expectedPortal = resolveExpectedPortal(
      options.stepPlan,
      options.expectedPortal,
      options.preflightPortal,
    );
    if (!expectedPortal) {
      return {
        ok: false,
        reason: 'post_apply_unexpected_change',
        conflicts: [{ kind: 'setting', fields: ['stepPlan'] }],
      };
    }
    const conflicts = diffPortalProjection(
      expectedPortal,
      portalAfter,
      options.stepPlan,
      portalDirDigits(portalAfter, frozenWorking.dirDigits),
      options.preflightPortal,
    );
    if (conflicts.length > 0) {
      return {
        ok: false,
        reason: 'post_apply_unexpected_change',
        conflicts,
      };
    }
  }
  const unknowns = collectUnknownPortalFields(
    frozenWorking,
    frozenWorking,
    portalAfter,
    portalState,
    vocab,
    false,
  );
  if (unknowns.length > 0) {
    return {
      ok: false,
      reason: 'portal_unknown',
      conflicts: [{ kind: 'setting', fields: unknowns }],
    };
  }
  const resolvedTracker =
    options?.trackerTarget !== undefined ? options.trackerTarget : frozenWorking.tracker;
  const target =
    resolvedTracker !== frozenWorking.tracker
      ? { ...frozenWorking, tracker: resolvedTracker }
      : frozenWorking;
  const conflicts = compareStates(target, portalState, 'portal');
  if (conflicts.length > 0) {
    return { ok: false, reason: 'post_apply_mismatch', conflicts };
  }
  return { ok: true, conflicts: [] };
}

/** Inputs to {@link verifyCloudSend} (frozen intent only; needs no sidecar or portal projection). */
export interface VerifyCloudSendInput {
  pulledFiles: BoardFiles;
  frozenWorkingFiles: BoardFiles;
  frozenWorkingMode: AreaCodeMode;
  decodeWorking: (files: BoardFiles, mode: AreaCodeMode | null) => WorkingState;
  modeEvidence: (files: BoardFiles) => AreaCodeMode | null;
  checkRoundTrip: (files: BoardFiles, mode: AreaCodeMode) => { ok: boolean; problems: unknown[] };
}

/** Result returned by {@link verifyCloudSend}. */
export interface VerifyCloudSendResult extends CloudVerifyResult {
  resolvedMode: AreaCodeMode;
}

function toBoardBuffers(files: BoardFiles, mode: AreaCodeMode): BoardBuffers {
  const names = files['names.bin'];
  const phone = files['phone.bin'];
  const cards = files['cards.bin'];
  if (!names || !phone || !cards) {
    throw new Error('verifyCloudSend requires names.bin, phone.bin, and cards.bin');
  }
  return { names, phone, cards, areaCodeMode: mode };
}

function diffBoardManagedKeys(pulledNames: Buffer, expectedNames: Buffer): string[] {
  const changed: string[] = [];
  for (const key of BOARD_MANAGED_CHECK_PULL_KEYS) {
    const field = FIELD_BY_KEY.get(key);
    if (!field) continue;
    const pulled = field.type.decode(
      pulledNames.subarray(field.offset, field.offset + field.type.size),
    );
    const expected = field.type.decode(
      expectedNames.subarray(field.offset, field.offset + field.type.size),
    );
    if (pulled !== expected) changed.push(key);
  }
  return changed;
}

/**
 * Non-circular semantic verification of a post-send SOAP residents pull against the
 * frozen working copy (§2.4). Needs no sidecar projection: post-apply already proved
 * `areaCodeMode` and Tracker state before `transmit_pending`.
 */
export function verifyCloudSend(input: VerifyCloudSendInput): VerifyCloudSendResult {
  const evidence = input.modeEvidence(input.pulledFiles);
  const resolvedMode: AreaCodeMode = evidence ?? input.frozenWorkingMode;

  if (evidence !== null && evidence !== input.frozenWorkingMode) {
    return {
      ok: false,
      reason: 'area_code_mode_mismatch',
      resolvedMode,
      conflicts: [{ kind: 'setting', fields: ['areaCodeMode'] }],
    };
  }

  const rt = input.checkRoundTrip(input.pulledFiles, resolvedMode);
  if (!rt.ok) {
    return {
      ok: false,
      reason: 'round_trip_failed',
      resolvedMode,
      conflicts: [{ kind: 'setting', fields: ['roundTrip'] }],
    };
  }

  const pulledBufs = toBoardBuffers(input.pulledFiles, resolvedMode);
  const expectedBufs = toBoardBuffers(input.frozenWorkingFiles, input.frozenWorkingMode);
  const pulledState = projectBoardToCloudState(
    pulledBufs,
    input.decodeWorking(input.pulledFiles, resolvedMode),
  );
  const expectedState = projectBoardToCloudState(
    expectedBufs,
    input.decodeWorking(input.frozenWorkingFiles, input.frozenWorkingMode),
  );

  // Reject duplicate normalized codes detected on raw names.bin rows before residentRows merges them.
  const dirIssues =
    pulledState.directoryIssues.length > 0
      ? pulledState.directoryIssues
      : expectedState.directoryIssues;
  if (dirIssues.length > 0) {
    return {
      ok: false,
      reason: 'directory_conflict',
      resolvedMode,
      conflicts: dirIssues.map((issue) => ({
        kind: issue.tabs[0] ?? 'resident',
        directoryCode: issue.directoryCode,
        fields: ['directoryCode'],
      })),
    };
  }

  const conflicts = compareStates(expectedState, pulledState, 'board');
  if (expectedState.dirDigits !== pulledState.dirDigits) {
    conflicts.push({ kind: 'setting', fields: ['dirDigits'] });
  }
  if (!extraBytesEqual(expectedState.extra, pulledState.extra)) {
    conflicts.push({ kind: 'setting', fields: ['extra'] });
  }
  const boardManagedDiffs = diffBoardManagedKeys(pulledBufs.names, expectedBufs.names);
  if (boardManagedDiffs.length > 0) {
    conflicts.push({ kind: 'setting', fields: boardManagedDiffs });
  }
  if (!sameMultiset(expectedState.unassignedCards, pulledState.unassignedCards)) {
    conflicts.push({ kind: 'card', fields: ['unassignedCards'] });
  }
  const rawSig = (s: CloudState) => s.rawCards.map((c) => `${c.cardNumber}:${c.rawCode}`);
  if (!sameMultiset(rawSig(expectedState), rawSig(pulledState))) {
    conflicts.push({ kind: 'card', fields: ['rawCards'] });
  }

  if (conflicts.length > 0) {
    return { ok: false, reason: 'state_mismatch', resolvedMode, conflicts };
  }
  return { ok: true, resolvedMode, conflicts: [] };
}
