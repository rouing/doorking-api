/**
 * @module src/board-profiles
 *
 * Board profiles: what a gate's board model, board revision and MemPLUS setting take away from the capabilities of its
 * family and connection type. A profile can only remove; an input that is Not set or Unknown removes nothing.
 */
import type { RecordChange } from './audit.ts';
import { MEMORY_CHIPS_OFFSET } from './board-offsets.ts';
import {
  isSoapConnType,
  type BoardModel,
  type BoardRevision,
  type ConnType,
  type GateCapabilities,
  type MemPlus,
  type ProfileCheck,
  type SendBlocker,
  type SystemFamily,
} from './types.ts';

/** What a rule takes away: `false` for a capability, or the values to take out of a list. */
export interface ProfileRemoval {
  liveRelays?: false;
  localRelays?: false;
  supportsRelay0?: false;
  supportsCards?: false;
  supportsSecurityLevels?: false;
  supportsApb?: false;
  supportsElevators?: false;
  supportsTracker?: false;
  areaCodeModes?: readonly (10 | 255)[];
  serialBauds?: readonly number[];
}

/** One rule of a profile. It applies when every condition it carries is met; a rule without a condition always applies. */
export interface ProfileRule {
  removes: ProfileRemoval;
  /** Met only when the revision is known and below this letter. */
  belowRevision?: BoardRevision;
  /** Met only when MemPLUS is set to Off. */
  whenMemPlus?: 'N';
  evidence: string;
}

export interface BoardModelProfile {
  model: BoardModel;
  rules: readonly ProfileRule[];
}

export interface ProfileInputs {
  boardModel: BoardModel | null;
  boardRevision: BoardRevision | null;
  memPlus: MemPlus | null;
}

const AREA_CODES_BELOW_E: ProfileRule = {
  removes: { areaCodeModes: [255] },
  belowRevision: 'E',
  evidence: 'A1; RN-6',
};
const BAUD_19200_BELOW_M: ProfileRule = {
  removes: { serialBauds: [19200] },
  belowRevision: 'M',
  evidence: 'A2',
};
const BAUD_19200_BELOW_L: ProfileRule = {
  removes: { serialBauds: [19200] },
  belowRevision: 'L',
  evidence: 'A2',
};
const LIVE_RELAYS_BELOW_Y: ProfileRule = {
  removes: { liveRelays: false, localRelays: false },
  belowRevision: 'Y',
  evidence: 'A7',
};

export const SERIES30_MODELS: readonly BoardModelProfile[] = [
  { model: '1833', rules: [AREA_CODES_BELOW_E, BAUD_19200_BELOW_M, LIVE_RELAYS_BELOW_Y] },
  {
    model: '1834',
    rules: [
      {
        removes: {
          supportsRelay0: false,
          supportsCards: false,
          supportsSecurityLevels: false,
          supportsApb: false,
          supportsElevators: false,
          supportsTracker: false,
        },
        evidence: 'A3; F-1; E; RN-4',
      },
      AREA_CODES_BELOW_E,
      BAUD_19200_BELOW_M,
      LIVE_RELAYS_BELOW_Y,
    ],
  },
  { model: '1835', rules: [AREA_CODES_BELOW_E, BAUD_19200_BELOW_M, LIVE_RELAYS_BELOW_Y] },
  { model: '1837', rules: [AREA_CODES_BELOW_E, BAUD_19200_BELOW_M, LIVE_RELAYS_BELOW_Y] },
  { model: '1838', rules: [AREA_CODES_BELOW_E, BAUD_19200_BELOW_L, LIVE_RELAYS_BELOW_Y] },
];

export const SERIES4E_MODELS: readonly BoardModelProfile[] = [
  { model: '1803PC', rules: [] },
  { model: '1815', rules: [] },
  { model: '1817', rules: [] },
  { model: '1818', rules: [{ removes: { supportsRelay0: false }, evidence: 'A14' }] },
];

/** The MemPLUS rule: with MemPLUS Off a Series 4E board has no cards, security levels, elevators or Tracker. */
export const SERIES4E_FAMILY_RULES: readonly ProfileRule[] = [
  {
    removes: {
      supportsCards: false,
      supportsSecurityLevels: false,
      supportsElevators: false,
      supportsTracker: false,
    },
    whenMemPlus: 'N',
    evidence: 'A13; RN-2; RN-4',
  },
];

const FAMILY_PROFILES: Record<
  SystemFamily,
  { models: readonly BoardModelProfile[]; familyRules: readonly ProfileRule[] }
> = {
  series30: { models: SERIES30_MODELS, familyRules: [] },
  series4e: { models: SERIES4E_MODELS, familyRules: SERIES4E_FAMILY_RULES },
  series1812: { models: [], familyRules: [] },
};

/**
 * The rules of a family and model: the family's rules followed by the model's (none when the model is not set or is
 * not one of the family's).
 *
 * @param systemFamily - The gate's family.
 * @param model - The gate's board model, or null when not set.
 * @returns The rules, in that order.
 */
export function profileRules(
  systemFamily: SystemFamily,
  model: BoardModel | null,
): readonly ProfileRule[] {
  const { models, familyRules } = FAMILY_PROFILES[systemFamily];
  const modelRules =
    model === null ? [] : (models.find((entry) => entry.model === model)?.rules ?? []);
  return [...familyRules, ...modelRules];
}

const ruleApplies = (rule: ProfileRule, inputs: ProfileInputs): boolean =>
  (rule.belowRevision === undefined ||
    (inputs.boardRevision !== null && inputs.boardRevision < rule.belowRevision)) &&
  (rule.whenMemPlus === undefined || inputs.memPlus === rule.whenMemPlus);

/**
 * The capabilities left after the rules that apply: a capability a rule names becomes false, and the values a rule
 * names leave their list. When Tracker is taken away, the relay count falls to the built-in relays; when live relays
 * are taken away, `liveRelaysReason` says so.
 *
 * @param base - The capabilities of the gate's family and connection type.
 * @param rules - From profileRules.
 * @param inputs - The gate's profile inputs.
 * @returns The profiled capabilities (never more than `base`).
 */
export function applyBoardProfile(
  base: GateCapabilities,
  rules: readonly ProfileRule[],
  inputs: ProfileInputs,
): GateCapabilities {
  const out: Record<string, unknown> = { ...base };
  for (const rule of rules) {
    if (!ruleApplies(rule, inputs)) continue;
    for (const [field, removed] of Object.entries(rule.removes)) {
      const current = out[field];
      if (Array.isArray(removed)) {
        if (Array.isArray(current))
          out[field] = current.filter((value) => !removed.includes(value));
      } else if (current === true) {
        out[field] = false;
      }
    }
  }
  const result = out as unknown as GateCapabilities;
  if (base.supportsTracker && !result.supportsTracker) result.maxRelays = base.builtInRelays;
  // Only a revision rule takes live relays away.
  if (base.liveRelays && !result.liveRelays) result.liveRelaysReason = 'boardRevision';
  return result;
}

/** The first rule that applies and names the field (a capability no rule can remove has none). */
const removingRule = (
  systemFamily: SystemFamily,
  inputs: ProfileInputs,
  field: keyof GateCapabilities,
): ProfileRule | undefined =>
  profileRules(systemFamily, inputs.boardModel).find(
    (entry) =>
      (entry.removes as Partial<Record<keyof GateCapabilities, unknown>>)[field] !== undefined &&
      ruleApplies(entry, inputs),
  );

/**
 * Which profile input takes a capability away, for the text that tells a gate admin what to change.
 *
 * @param systemFamily - The gate's family.
 * @param inputs - The gate's profile inputs.
 * @param field - The capability.
 * @returns The input of the first rule that applies and names the field, or null when no rule does.
 */
export function removedBy(
  systemFamily: SystemFamily,
  inputs: ProfileInputs,
  field: keyof GateCapabilities,
): 'model' | 'boardRevision' | 'memPlus' | null {
  const rule = removingRule(systemFamily, inputs, field);
  if (!rule) return null;
  if (rule.belowRevision !== undefined) return 'boardRevision';
  if (rule.whenMemPlus !== undefined) return 'memPlus';
  return 'model';
}

const FAMILY_LABELS: Record<SystemFamily, string> = {
  series30: 'Series 30',
  series4e: 'Series 4E',
  series1812: 'Series 1812',
};

/**
 * The short name of a family, as refusal texts use it.
 *
 * @param systemFamily - The gate's family.
 * @returns For example 'Series 4E'.
 */
export function familyLabel(systemFamily: SystemFamily): string {
  return FAMILY_LABELS[systemFamily];
}

/** How a refusal names a capability, as it reads inside a sentence; plural names take a plural verb. */
const FEATURE_NAMES: Partial<Record<keyof GateCapabilities, { name: string; plural?: boolean }>> = {
  liveRelays: { name: 'live relay control' },
  localRelays: { name: 'local serial relay control' },
  supportsRelay0: { name: 'Relay 0' },
  supportsCards: { name: 'cards', plural: true },
  supportsSecurityLevels: { name: 'security levels', plural: true },
  supportsApb: { name: 'Anti-Pass Back' },
  supportsElevators: { name: 'elevator control' },
  supportsTracker: { name: 'Tracker expansion' },
  supportsAreaCodes: { name: 'area-code table' },
  supportsHiddenDirectory: { name: 'hiding directory listings' },
  supportsDirDigits: { name: 'changing the directory code length' },
  areaCodeModes: { name: '255 area codes', plural: true },
  serialBauds: { name: '19200 baud' },
  supportsOutsideLineDigit: { name: 'the outside-line digit' },
  supportsMemPlus: { name: 'MemPLUS' },
  supportsDkCloud: { name: 'DK Cloud' },
  supportsLocalSerialSend: { name: 'Web Serial send' },
};

/**
 * The refusal text for a request that needs a capability the gate does not have. Names DK Cloud when the overlay
 * disables the capability, the board-profile input when a profile took it away, or the gate's family otherwise.
 *
 * @param gate - The gate's family, optional connection/DK Cloud state and board profile (an omitted input is Not set).
 * @param capability - The capability the request needs.
 * @returns The text of the refusal.
 */
export function profileUnsupportedMessage(
  gate: {
    systemFamily: SystemFamily;
    connType?: ConnType | null;
    boardModel?: BoardModel | null;
    boardRevision?: BoardRevision | null;
    memPlus?: MemPlus | null;
    dkCloudEnabled?: boolean;
  },
  capability: keyof GateCapabilities,
): string {
  const inputs: ProfileInputs = {
    boardModel: gate.boardModel ?? null,
    boardRevision: gate.boardRevision ?? null,
    memPlus: gate.memPlus ?? null,
  };
  const { name, plural = false } = FEATURE_NAMES[capability] ?? { name: capability };
  const subject = name.charAt(0).toUpperCase() + name.slice(1);
  const need = plural ? 'need' : 'needs';
  if (
    gate.dkCloudEnabled === true &&
    (gate.connType === undefined || isSoapConnType(gate.connType)) &&
    (capability === 'supportsDirDigits' || capability === 'supportsLocalSerialSend')
  ) {
    return `${subject} ${plural ? 'are' : 'is'} not supported while DK Cloud is enabled for this gate.`;
  }
  const rule = removingRule(gate.systemFamily, inputs, capability);
  if (!rule)
    return `${subject} ${plural ? 'are' : 'is'} not supported on ${familyLabel(gate.systemFamily)} gates`;
  if (rule.belowRevision !== undefined) {
    return (
      `${subject} ${need} board revision ${rule.belowRevision} or later, and this gate's board revision is set to ${inputs.boardRevision}. ` +
      'If that is wrong, change it in Gate login.'
    );
  }
  if (rule.whenMemPlus !== undefined) {
    return `${subject} ${need} MemPLUS, and MemPLUS is set to Off for this gate. If that is wrong, change it in Gate login.`;
  }
  return `The ${inputs.boardModel} does not have ${name}. If the model is wrong, change it in Gate login.`;
}

/** Settings a capability covers, by key (checked first) and by group. */
const SETTING_KEY_REQUIRES: readonly [RegExp, keyof GateCapabilities][] = [
  [/^relay0[A-Z]/, 'supportsRelay0'],
  [/^holdOpenRelay0$/, 'supportsRelay0'],
  [/^holidaysForSecurity$/, 'supportsSecurityLevels'],
  [/^outsideLineDigit$/, 'supportsOutsideLineDigit'],
];
const SETTING_GROUP_REQUIRES: Readonly<Record<string, keyof GateCapabilities>> = {
  Security: 'supportsSecurityLevels',
  'Anti-Pass Back': 'supportsApb',
  Elevator: 'supportsElevators',
  'Relay Elevator': 'supportsElevators',
};

/**
 * The capabilities a board setting needs: the one its key names first, then the one of its group.
 *
 * @param key - The setting's key.
 * @param group - The setting's group.
 * @returns The capabilities (none for most settings).
 */
export function settingRequires(key: string, group: string): (keyof GateCapabilities)[] {
  const byKey = SETTING_KEY_REQUIRES.filter(([pattern]) => pattern.test(key)).map(
    ([, capability]) => capability,
  );
  const byGroup = SETTING_GROUP_REQUIRES[group];
  return byGroup && !byKey.includes(byGroup) ? [...byKey, byGroup] : byKey;
}

/** The label change lists give a gate-setting change, followed by the setting's group. */
export const GATE_SETTING_CHANGE_LABEL = 'Gate setting: ';

const cardList = (shown: string): string[] =>
  shown
    .split(',')
    .map((card) => card.trim())
    .filter(Boolean);

/**
 * Entry fields a capability covers, under the labels change lists use. `adds` tells a change that puts data there from
 * a clear: no card, security level 0, elevator reference 0 or 1, no floor. `written` is the security level of the
 * blank phone record the server writes for a new record ('0' or '1', by image) or a deleted entry ('1'), when the
 * server may have written the field in this change, else null; that level is the server's, not an edit.
 */
export const ENTRY_FIELD_REQUIRES: Readonly<
  Record<
    string,
    {
      label: string;
      requires: keyof GateCapabilities;
      adds: (from: string, to: string, written: string | null) => boolean;
    }
  >
> = {
  cards: {
    label: 'Cards',
    requires: 'supportsCards',
    adds: (from, to) => cardList(to).some((card) => !cardList(from).includes(card)),
  },
  securityLevel: {
    label: 'Security',
    requires: 'supportsSecurityLevels',
    adds: (_from, to, written) => to !== '' && to !== '0' && to !== written,
  },
  elevatorRef: {
    label: 'Elevator',
    requires: 'supportsElevators',
    adds: (_from, to) => !['', '0', '1'].includes(to),
  },
  floor: { label: 'Floor', requires: 'supportsElevators', adds: (_from, to) => to !== '' },
};
const ENTRY_FIELD_BY_LABEL = new Map(
  Object.values(ENTRY_FIELD_REQUIRES).map((entry) => [entry.label, entry]),
);

/**
 * Each field of a change that needs a capability `caps` lacks, with that capability. The server writes a blank phone
 * record where a field was empty before (a new record) and for an entry that is blank after the change (a deletion).
 * A deletion's level is 0 or 1 whatever the image, because deletions saved by older versions wrote byte 8 = 0x01 on
 * every image.
 */
function blockedFields(
  change: RecordChange,
  caps: GateCapabilities,
  blankLevel: string,
  blankCodes: ReadonlySet<string>,
): { field: RecordChange['fields'][number]; capability: keyof GateCapabilities }[] {
  const lacks = (capability: keyof GateCapabilities) => caps[capability] === false;
  if (change.label.startsWith(GATE_SETTING_CHANGE_LABEL)) {
    const capability = settingRequires(
      change.key,
      change.label.slice(GATE_SETTING_CHANGE_LABEL.length),
    ).find(lacks);
    return capability ? change.fields.map((field) => ({ field, capability })) : [];
  }
  const blank = blankCodes.has(change.key);
  return change.fields.flatMap((field) => {
    const entry = ENTRY_FIELD_BY_LABEL.get(field.field);
    const written = blank ? '1' : field.from === '' ? blankLevel : null;
    return entry && lacks(entry.requires) && entry.adds(field.from, field.to, written)
      ? [{ field, capability: entry.requires }]
      : [];
  });
}

/**
 * The send blockers for changes that add or alter data for a capability the gate's board does not have: a changed
 * setting that needs it, or an entry field set to a value that is not a clear. Removals, clears and the blank record
 * the server writes for a new record or a deleted entry are not blockers.
 *
 * @param gate - The gate's family, optional connection/DK Cloud state and board profile.
 * @param changes - Every change, as changeDetails lists them (not cut).
 * @param caps - The gate's capabilities with its board profile applied.
 * @param blankLevel - blankSecurityLevel of the names.bin the changes lead to.
 * @param blankCodes - blankEntryCodes of the copy the changes lead to.
 * @returns Structured blockers carrying only each change's blocking fields.
 */
export function sendBlockers(
  gate: Parameters<typeof profileUnsupportedMessage>[0],
  changes: readonly RecordChange[],
  caps: GateCapabilities,
  blankLevel: string,
  blankCodes: ReadonlySet<string>,
): SendBlocker[] {
  return changes.flatMap((change) => {
    const blocked = blockedFields(change, caps, blankLevel, blankCodes);
    const first = blocked[0];
    if (!first) return [];
    return [
      {
        source: 'board_profile' as const,
        code: 'SEND_BLOCKED_PROFILE',
        change: { ...change, fields: blocked.map(({ field }) => field) },
        message: profileUnsupportedMessage(gate, first.capability),
      },
    ];
  });
}

/**
 * The refusal text for changes of which some need a capability the gate does not have, or null when none does.
 *
 * @param gate - The gate's family and board profile.
 * @param changes - The changes, as changeDetails lists them.
 * @param caps - The gate's capabilities with its board profile applied.
 * @param blankLevel - blankSecurityLevel of the names.bin the changes lead to.
 * @param blankCodes - blankEntryCodes of the copy the changes lead to.
 * @returns profileUnsupportedMessage for the first capability lacking, or null.
 */
export function profileChangeRefusal(
  gate: Parameters<typeof profileUnsupportedMessage>[0],
  changes: readonly RecordChange[],
  caps: GateCapabilities,
  blankLevel: string,
  blankCodes: ReadonlySet<string>,
): string | null {
  for (const change of changes) {
    const [blocked] = blockedFields(change, caps, blankLevel, blankCodes);
    if (blocked) return profileUnsupportedMessage(gate, blocked.capability);
  }
  return null;
}

/** The chip byte each Series 30 model goes with: no MemPLUS on the 1834, MemPLUS on the others. */
const SERIES30_MODEL_CHIPS: Partial<Record<BoardModel, number>> = {
  '1833': 0x01,
  '1834': 0x00,
  '1835': 0x01,
  '1837': 0x01,
  '1838': 0x01,
};

/** Per family, the profile input the chip byte is compared with, and whether a chip agrees with it (undefined: no answer). */
const CHIP_CHECKS: Partial<
  Record<
    SystemFamily,
    {
      input: 'boardModel' | 'memPlus';
      agrees: (chip: number, inputs: ProfileInputs) => boolean | undefined;
    }
  >
> = {
  series30: {
    input: 'boardModel',
    agrees: (chip, { boardModel }) => {
      const expected = boardModel === null ? undefined : SERIES30_MODEL_CHIPS[boardModel];
      return expected === undefined || (chip !== 0x00 && chip !== 0x01)
        ? undefined
        : chip === expected;
    },
  },
  series4e: {
    input: 'memPlus',
    agrees: (chip, { memPlus }) =>
      memPlus === null ? undefined : (memPlus === 'Y') === (chip !== 0x00),
  },
};

interface ProfileCheckGate {
  systemFamily: SystemFamily;
  boardModel?: BoardModel | null;
  memPlus?: MemPlus | null;
}

/**
 * Compares the gate's board model (Series 30) or MemPLUS input (Series 4E) with the Memory chips byte of the last
 * residents pull. Advice only: whether that byte is the board's own or what the last programmer wrote is not known.
 *
 * @param gate - The gate's family and board profile (an omitted input is Not set).
 * @param baseNames - names.bin of the base copy, or null when there is none.
 * @returns 'unknown' when there is no base, the deciding input is not set or the chip value decides nothing; chip is
 *   the byte read (null without a base or on a family without the check).
 */
export function profileCheck(
  gate: ProfileCheckGate,
  baseNames: Uint8Array | null | undefined,
): ProfileCheck {
  const check = CHIP_CHECKS[gate.systemFamily];
  const chip =
    check && baseNames && baseNames.length > MEMORY_CHIPS_OFFSET
      ? (baseNames[MEMORY_CHIPS_OFFSET] ?? null)
      : null;
  if (!check || chip === null) return { state: 'unknown', chip };
  const agrees = check.agrees(chip, {
    boardModel: gate.boardModel ?? null,
    boardRevision: null,
    memPlus: gate.memPlus ?? null,
  });
  return { state: agrees === undefined ? 'unknown' : agrees ? 'ok' : 'mismatch', chip };
}

/**
 * The job-log and History line for a residents pull whose profileCheck is a mismatch. It says what the last pull
 * reports, not what the board has.
 *
 * @param gate - The gate's family and board profile.
 * @param chip - The chip byte from profileCheck.
 * @param chipLabel - The decoded Memory chips value of that byte ('' when it decodes as blank).
 * @returns The line.
 */
export function profileMismatchNotice(
  gate: ProfileCheckGate,
  chip: number,
  chipLabel: string,
): string {
  const reported = `Memory chips ${chipLabel ? `"${chipLabel}"` : 'blank'} (0x${chip.toString(16).padStart(2, '0')})`;
  const input =
    CHIP_CHECKS[gate.systemFamily]?.input === 'memPlus'
      ? `MemPLUS, which is set to ${gate.memPlus === 'Y' ? 'On' : 'Off'} for this gate`
      : `the board model set for this gate (${gate.boardModel})`;
  return `The last pull reports ${reported}, which does not match ${input}. Nothing was blocked or changed.`;
}

const SOAP_MODEL_NUMBERS: Partial<Record<BoardModel, string>> = {
  '1833': '1833/1835/1837/1838',
  '1834': '1834',
  '1835': '1833/1835/1837/1838',
  '1837': '1833/1835/1837/1838',
  '1838': '1833/1835/1837/1838',
};

/**
 * The ModelNumber flag of StartSessionSeries30 for a board model.
 *
 * @param boardModel - The gate's board model.
 * @returns '1834' or '1833/1835/1837/1838'; undefined when the model is not set or is not a Series 30 model.
 */
export function soapModelNumber(boardModel: BoardModel | null | undefined): string | undefined {
  return boardModel ? SOAP_MODEL_NUMBERS[boardModel] : undefined;
}

/**
 * The MemPlus parameter of StartSessionSeries4e: 'N' only when MemPLUS is Off; Not set sends 'Y'.
 *
 * @param memPlus - The gate's MemPLUS input.
 * @returns 'Y' or 'N'.
 */
export function soapMemPlus(memPlus: MemPlus | null | undefined): MemPlus {
  return memPlus === 'N' ? 'N' : 'Y';
}
