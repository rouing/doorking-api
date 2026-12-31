/**
 * @module test/helpers/cloud-fixtures
 *
 * Shared synthetic fixtures for DK Cloud codec, state, and sidecar-client tests.
 *
 * Fixture rules:
 * 1. Board state is produced ONLY by encoding and decoding real Series 30 binary buffers;
 *    never mutate a decoded `CloudState` to bypass validation rules.
 * 2. Portal fixtures are constructed independently in captured live shapes (for example:
 *    `tracker1Available`/`tracker2Available` are `false` while `trackerEnabled` is `false`,
 *    and relays 3..18 are hidden while Tracker is off). They are never derived from board
 *    settings or production key names.
 * 3. Any unknown setting key passed to board-setting helpers throws immediately.
 */

import { namesLayout } from '../../src/board-files.ts';
import { DISPLAY_LINES_OFFSET } from '../../src/board-offsets.ts';
import { GATE_SETTING_FIELDS, applyGateSettings } from '../../src/gate-settings.ts';
import {
  PORTAL_LABELS,
  projectBoardToCloudState,
  type CloudState,
  type PortalVocabulary,
} from '../../src/cloud-state.ts';
import { decodeWorking, type WorkingState } from '../../src/gate-state.ts';
import type { BoardBuffers } from '../../src/residents-edit.ts';
import type {
  DaysOfWeek,
  HoldOpenSlot,
  PortalContent,
  Resident,
  SecurityLevelConfig,
  Vendor,
} from '../../src/cloud-wire.ts';
import type { AreaCodeMode, BoardFiles } from '../../src/types.ts';

/** Valid Series 30 setting keys accepted by {@link applyBoardSettings}. */
const KNOWN_SETTING_KEYS = new Set(GATE_SETTING_FIELDS.map((field) => field.key));

/** Seven-day mask with every day unchecked. */
export const NO_DAYS: DaysOfWeek = Object.freeze({
  sun: false,
  mon: false,
  tue: false,
  wed: false,
  thu: false,
  fri: false,
  sat: false,
});

/** Standard synthetic gate binding for tests. */
export const SYNTH_BINDING = Object.freeze({
  entrySystemId: '10001',
  wirePhone: '5550100',
  masterCode: '1234',
});

/** Standard synthetic credentials for tests. */
export const SYNTH_CREDS = Object.freeze({
  username: 'synth-user-01',
  password: 'synth-password-secret',
});

/** Synthetic APB vocabulary representing captured live `<select>` labels (for tests that need enabled APB). */
export const SYNTH_CAPTURED_APB_LABELS = Object.freeze({
  apbMode: Object.freeze({
    Off: 'Off (Live)',
    Passive: 'Passive (Live)',
    Active: 'Active (Live)',
    Trap: 'Trap (Live)',
  }),
  apbCounterEvery: Object.freeze({
    Off: 'Off (Live)',
    '15 Mins': 'Every 15 Mins',
    '30 Mins': 'Every 30 Mins',
    Hour: 'Every Hour',
  }),
});

/** Synthetic memory dropdown labels representing captured live `<select>` labels. */
export const SYNTH_CAPTURED_MEMORY_LABELS: Readonly<Record<string, string>> = Object.freeze({
  '1000': '1000 (Live)',
  '2000': '2000 (Live)',
  '3000': '3000 (Live)',
});

/** Synthetic captured blank-security-level value representing live portal behavior (BB-9, DD-4: max 2 chars). */
export const SYNTH_CAPTURED_BLANK_SECURITY_LEVEL = 'NA';

/** Captured live portal vocabulary combining locked area-code labels with synthetic memory/APB/blank-level labels. */
export const SYNTH_CAPTURED_VOCAB: PortalVocabulary = Object.freeze({
  areaCodes: PORTAL_LABELS.areaCodes,
  memory: SYNTH_CAPTURED_MEMORY_LABELS,
  apbMode: SYNTH_CAPTURED_APB_LABELS.apbMode,
  apbCounterEvery: SYNTH_CAPTURED_APB_LABELS.apbCounterEvery,
  blankSecurityLevel: SYNTH_CAPTURED_BLANK_SECURITY_LEVEL,
});

/** Ten blank DeviceAssociation rows matching the fixed form rows `0..9` returned by the sidecar. */
export const TEN_BLANK_DEVICE_ASSOCIATIONS = Object.freeze(
  Array.from({ length: 10 }, (_, index) => Object.freeze({ index, device: '', from: '', to: '' })),
);

/** Throws if any key in `edits` is not a real Series 30 setting key in `gate-settings.ts`. */
export function assertKnownSettingKeys(edits: Readonly<Record<string, string>>): void {
  for (const key of Object.keys(edits)) {
    if (!KNOWN_SETTING_KEYS.has(key)) {
      throw new Error(`Unknown Series 30 setting key in fixture: "${key}"`);
    }
  }
}

/** Creates an empty, round-trip-valid Series 30 board buffer triple. */
export function makeEmptyBuffers(mode: AreaCodeMode = 255): BoardBuffers {
  const names = Buffer.alloc(64000, 0xff);
  names[0x40] = 3; // dirDigits = 3
  names[0xfb] = 0x01; // MemPLUS
  names[0x10] = 60; // talkTime 1:00
  names[0x11] = 5; // relay0Time = 5
  names[0x04] = 7; // relay1Time = 7
  names[0x05] = 8; // relay2Time = 8
  names[0x41] = 0; // postalSwitch
  names[0x42] = 0; // rotaryDial9
  names.fill(0x00, 0x5c, 0x5c + 19); // holdOpenRelay0..18
  names.fill(0x00, 0xc6, 0xc6 + 8); // elevator1..8Elevators
  names[0xf7] = 0x00; // relay0Elevators
  names.fill(0x00, 0x231, 0x231 + 18); // relay1..18Elevators
  names.fill(0x20, 0x100, 0x114);
  names.fill(0x20, 0x144, 0x145);
  names.fill(0x20, 0x179, 0x18d);
  names.write('WELCOME'.padEnd(48, ' '), 0x114, 'latin1');
  names.write('ENTER CODE'.padEnd(52, ' '), 0x145, 'latin1');
  names.fill(0x20, DISPLAY_LINES_OFFSET, DISPLAY_LINES_OFFSET + 8 * 20);
  names[0x0f8] = 0x00;
  names[0x0f9] = 0x0f;
  names[0x0fa] = 0x80;
  const phone = Buffer.alloc(0x7580, 0xff);
  const cards = Buffer.alloc(0x7d00, 0xff);
  return { names, phone, cards, areaCodeMode: mode };
}

/** Converts a `BoardBuffers` triple into a `BoardFiles` map. */
export function buffersToFiles(bufs: BoardBuffers): BoardFiles {
  return { 'names.bin': bufs.names, 'phone.bin': bufs.phone, 'cards.bin': bufs.cards };
}

/** Clones a `BoardBuffers` triple without mutating the source. */
export function cloneBuffers(bufs: BoardBuffers): BoardBuffers {
  return {
    names: Buffer.from(bufs.names),
    phone: Buffer.from(bufs.phone),
    cards: Buffer.from(bufs.cards),
    areaCodeMode: bufs.areaCodeMode,
  };
}

/** Writes a raw resident or vendor record directly into board bytes (matching `residents-edit.ts`). */
export function writeResidentEntry(
  bufs: BoardBuffers,
  slot: number,
  opts: {
    code: string;
    name: string;
    vendor?: boolean;
    hidden?: boolean;
    phone?: string;
    entryCode?: string;
    sec?: number;
    elev?: number;
    noLevel?: boolean;
    floor?: number;
    cards?: number[];
  },
): void {
  const dirStart = namesLayout(bufs.names, bufs.areaCodeMode).directoryOffset;
  const nOff = dirStart + slot * 20;
  bufs.names.write(opts.name.padEnd(15, ' ').slice(0, 15), nOff, 'latin1');
  // Vendors never have bit 5 (shown) set on Series 30 hardware: 0x01 for vendor.
  bufs.names[nOff + 15] = opts.vendor ? 0x01 : opts.hidden ? 0x00 : 0x20;
  bufs.names.write(opts.code.padStart(4, ' '), nOff + 16, 'latin1');

  const pOff = slot * 10;
  const codeHex = opts.code.padStart(4, 'f');
  Buffer.from(codeHex, 'hex').copy(bufs.phone, pOff);
  bufs.phone[pOff + 2] = 0xff;
  if (opts.phone) {
    const num = Number(opts.phone.replace(/\D/g, ''));
    bufs.phone[pOff + 3] = (num >> 16) & 0xff;
    bufs.phone[pOff + 4] = (num >> 8) & 0xff;
    bufs.phone[pOff + 5] = num & 0xff;
  } else {
    bufs.phone.fill(0xff, pOff + 3, pOff + 6);
  }
  if (opts.entryCode) {
    Buffer.from(opts.entryCode.padStart(4, 'f'), 'hex').copy(bufs.phone, pOff + 6);
  } else {
    bufs.phone.fill(0xff, pOff + 6, pOff + 8);
  }
  if (opts.noLevel) {
    bufs.phone[pOff + 8] = 0xff;
  } else {
    const sec = opts.sec ?? 1;
    const elev = opts.elev ? opts.elev - 1 : 0;
    bufs.phone[pOff + 8] = (sec & 0x1f) | ((elev & 0x07) << 5);
  }
  bufs.phone[pOff + 9] = opts.floor ?? 0xff;

  let cSlot = 0;
  for (let i = 0; i < bufs.cards.length; i += 4) {
    if (bufs.cards[i] === 0xff && bufs.cards[i + 1] === 0xff) {
      cSlot = i;
      break;
    }
  }
  for (const card of opts.cards ?? []) {
    bufs.cards.writeUInt16BE(card, cSlot);
    Buffer.from(codeHex, 'hex').copy(bufs.cards, cSlot + 2);
    cSlot += 4;
  }
}

/** Appends an unassigned card (`0xFFFF` owner) directly to `cards.bin`. */
export function writeUnassignedCard(bufs: BoardBuffers, cardNumber: number): void {
  let cSlot = 0;
  while (cSlot < bufs.cards.length && bufs.cards[cSlot] !== 0xff) cSlot += 4;
  bufs.cards.writeUInt16BE(cardNumber, cSlot);
  bufs.cards[cSlot + 2] = 0xff;
  bufs.cards[cSlot + 3] = 0xff;
}

/** Appends a raw non-BCD / mass-enable card (`0xABxx`, etc.) directly to `cards.bin`. */
export function writeRawCard(
  bufs: BoardBuffers,
  cardNumber: number,
  rawHighByte: number,
  rawLowByte: number,
): void {
  let cSlot = 0;
  while (cSlot < bufs.cards.length && bufs.cards[cSlot] !== 0xff) cSlot += 4;
  bufs.cards.writeUInt16BE(cardNumber, cSlot);
  bufs.cards[cSlot + 2] = rawHighByte;
  bufs.cards[cSlot + 3] = rawLowByte;
}

/** Applies setting edits directly into `names.bin` bytes using `gate-settings.ts`; unknown keys throw. */
export function applyBoardSettings(
  bufs: BoardBuffers,
  settings: Readonly<Record<string, string>>,
  options?: { restore?: boolean },
): BoardBuffers {
  assertKnownSettingKeys(settings);
  const { buffer } = applyGateSettings(bufs.names, { ...settings }, options);
  return { ...bufs, names: buffer };
}

/** Writes raw bytes for a known setting directly into `names.bin` (for unreadable/high-bit/unset tests). */
export function writeRawSettingBytes(
  bufs: BoardBuffers,
  offset: number,
  bytes: readonly number[],
): void {
  for (let i = 0; i < bytes.length; i++) {
    bufs.names[offset + i] = bytes[i] ?? 0;
  }
}

/** Decodes `BoardBuffers` directly via `decodeWorking`. */
export function decodeBoard(bufs: BoardBuffers): WorkingState {
  return decodeWorking(bufs);
}

/** Writes up to 8 twenty-character display lines directly into `names.bin`. */
export function writeDisplayLines(bufs: BoardBuffers, lines: readonly string[]): void {
  for (let i = 0; i < 8; i++) {
    const line = (lines[i] ?? '').padEnd(20, ' ').slice(0, 20);
    bufs.names.write(line, DISPLAY_LINES_OFFSET + i * 20, 'latin1');
  }
}

/** Ordinary-gate fixture covering real DoorKing32 contents for the Wave 3 goal test. */
export interface OrdinaryGateFixture {
  baseBufs: BoardBuffers;
  workingBufs: BoardBuffers;
  base: CloudState;
  working: CloudState;
  portal: PortalContent;
  vocab: PortalVocabulary;
  message48: string;
  displayLines: readonly string[];
}

/**
 * Builds a synthetic "ordinary gate" fixture from real Series 30 board bytes and an independent
 * live portal shape: vendor, resident at level 00 (evicted tenant, byte 0x00), default blank code
 * (byte 0x01 on MemPLUS), unsorted card owners in `cards.bin`, 8-line display text, a 48-char
 * single-line message, and ten blank DeviceAssociation form rows (`0..9`).
 */
export function makeOrdinaryGateFixture(): OrdinaryGateFixture {
  const message48 = 'WELCOME TO OAKWOOD COURT PLEASE ENTER YOUR CODE!';
  const displayLines = [
    'OAKWOOD COURT',
    'USE DIRECTORY',
    'TO FIND TENANT',
    'PRESS CALL KEY',
    'WAIT FOR ANSWER',
    'VISITOR ACCESS',
    'HOURS 8AM TO 9PM',
    'THANK YOU',
  ] as const;

  const baseBufs = makeEmptyBuffers(255);
  // Write master code matching SYNTH_BINDING.masterCode ('1234') as DoorKing32 stores it at 0x00..0x03.
  Buffer.from([1, 2, 3, 4]).copy(baseBufs.names, 0);
  // Match syntheticGate round-trip defaults for security level relay/floor masks.
  for (const field of GATE_SETTING_FIELDS) {
    if (/^sec\d+tz\d(Relays|Floors)$/.test(field.key)) {
      baseBufs.names.fill(0, field.offset, field.offset + field.type.size);
    }
  }
  // Match makeLivePortal hardware identity (3000 memory, multipleSystems No).
  baseBufs.names[0x06] = 0x0a;
  Buffer.from('00f9e00182b0', 'hex').copy(baseBufs.names, 0xbf);
  writeDisplayLines(baseBufs, displayLines);
  baseBufs.names.write(message48.padEnd(48, ' '), 0x114, 'latin1');

  // Unsorted cards in cards.bin: slot 0 has card 00500 (code 001), slot 1 has 00100 (code 002), slot 2 has 00250 (code 900).
  writeResidentEntry(baseBufs, 0, {
    code: '001',
    name: 'ALICE ACTIVE',
    phone: '5550101',
    entryCode: '1111',
    sec: 1,
    elev: 1,
    cards: [500],
  });
  writeResidentEntry(baseBufs, 1, {
    code: '002',
    name: 'BOB EVICTED',
    phone: '5550102',
    entryCode: '2222',
    sec: 0,
    elev: 1,
    cards: [100],
  });
  writeResidentEntry(baseBufs, 2, {
    code: '003',
    name: '',
    sec: 1,
    elev: 1,
  });
  writeResidentEntry(baseBufs, 3, {
    code: '900',
    name: 'ACME PLUMBER',
    vendor: true,
    entryCode: '9000',
    sec: 1,
    elev: 1,
    cards: [250],
  });

  // Ordinary edit: rename resident 001 and tweak relay1Time; keep evicted 002 at level 00.
  const workingBufs = applyBoardSettings(cloneBuffers(baseBufs), { relay1Time: '9' });
  const dirStart = namesLayout(workingBufs.names, workingBufs.areaCodeMode).directoryOffset;
  workingBufs.names.write('ALICE UPDATED'.padEnd(15, ' '), dirStart, 'latin1');

  const portal = makeLivePortal({
    overrides: {
      residents: [
        makePortalResident({
          id: 'r-1',
          directoryCode: '001',
          name: 'ALICE ACTIVE',
          areaCode: '',
          phone: '555-0101',
          entryCode: '1111',
          securityLevel: '01',
          elevatorRefno: '1',
          device: '00500',
          cards: [{ device: '00500', notes: '' }],
        }),
        makePortalResident({
          id: 'r-2',
          directoryCode: '002',
          name: 'BOB EVICTED',
          areaCode: '',
          phone: '555-0102',
          entryCode: '2222',
          securityLevel: '00',
          elevatorRefno: '1',
          device: '00100',
          cards: [{ device: '00100', notes: '' }],
        }),
      ],
      vendors: [
        makePortalVendor({
          id: 'v-1',
          directoryCode: '900',
          name: 'ACME PLUMBER',
          entryCode: '9000',
          securityLevel: '01',
          elevatorRefno: '1',
          device: '00250',
          cards: [{ device: '00250', notes: '' }],
        }),
      ],
      deviceAssociations: TEN_BLANK_DEVICE_ASSOCIATIONS.map((row) => ({ ...row })),
      systemMessage: {
        mode: 'Single Line',
        singleLineMessage: message48,
        singleLineInstructions: 'ENTER CODE',
        eightLineMessages: ['', '', '', ''],
        eightLineInstructions: ['', '', '', ''],
      },
    },
  });

  return {
    baseBufs,
    workingBufs,
    base: projectBoardToCloudState(baseBufs, decodeBoard(baseBufs)),
    working: projectBoardToCloudState(workingBufs, decodeBoard(workingBufs)),
    portal,
    vocab: SYNTH_CAPTURED_VOCAB,
    message48,
    displayLines,
  };
}

/** Builds a portal resident row in live DK Cloud shape. */
export function makePortalResident(overrides: Partial<Resident> = {}): Resident {
  return {
    id: 'res-1',
    name: 'ALICE',
    hide: false,
    areaCode: '',
    phone: '555-0100',
    directoryCode: '001',
    entryCode: '',
    securityLevel: '01',
    deviceType: 'Card',
    device: '',
    multiDevice: '',
    floor: '',
    elevatorRefno: '1',
    notes: 'preserve me',
    extraDevices: '',
    cards: [],
    ...overrides,
  };
}

/** Builds a portal vendor row in live DK Cloud shape. */
export function makePortalVendor(overrides: Partial<Vendor> = {}): Vendor {
  return {
    id: 'ven-1',
    name: 'PLUMBER',
    directoryCode: '900',
    entryCode: '',
    securityLevel: '01',
    deviceType: 'Card',
    device: '',
    multiDevice: '',
    floor: '',
    elevatorRefno: '1',
    notes: 'vendor note',
    extraDevices: '',
    cards: [],
    ...overrides,
  };
}

/** Options controlling live portal shape generation (independent of board settings). */
export interface LivePortalOptions {
  trackerEnabled?: boolean;
  tracker1Enabled?: boolean;
  tracker2Enabled?: boolean;
  memoryLabel?: string;
  areaCodesLabel?: string;
  areaCodesOptions?: string[];
  digitsInDirCode?: string;
  apbModeLabel?: string;
  apbModeOptions?: string[];
  apbCounterEveryLabel?: string;
  apbCounterEveryOptions?: string[];
  overrides?: Partial<PortalContent>;
}

/**
 * Builds an independent synthetic portal content fixture in captured live shapes:
 * - While `trackerEnabled` is `false`, `tracker1Available` and `tracker2Available` are `false`
 *   and only relays `0..2` are exposed on `Relays.aspx`.
 * - While `trackerEnabled` is `true`, `tracker1Available`/`tracker2Available` are `true` and
 *   expansion relays `3..18` appear when their respective Tracker board is enabled.
 */
export function makeLivePortal(options: LivePortalOptions = {}): PortalContent {
  const trackerEnabled = options.trackerEnabled ?? false;
  const tracker1Enabled = trackerEnabled && (options.tracker1Enabled ?? false);
  const tracker2Enabled = trackerEnabled && (options.tracker2Enabled ?? false);

  const holdOpen: HoldOpenSlot[] = ([1, 2, 3, 4, 5, 6, 7, 999] as const).map((slot) => ({
    slot,
    beginTime: '',
    endTime: '',
    days: { ...NO_DAYS },
    relays: Object.fromEntries(Array.from({ length: 19 }, (_, r) => [r, false])),
  }));

  const securityLevels: Record<string, SecurityLevelConfig> = {};
  for (let level = 2; level <= 30; level++) {
    const padded = String(level).padStart(2, '0');
    for (const tz of [1, 2, 3, 4] as const) {
      securityLevels[`${padded}:${tz}`] = {
        level: padded,
        timeZone: tz,
        timeZoneLabel: `TZ${tz}`,
        isHolidayMode: false,
        description: `Level ${padded}`,
        beginTime: '',
        endTime: '',
        days: { ...NO_DAYS },
        relays: Object.fromEntries(Array.from({ length: 19 }, (_, r) => [r, false])),
        floors: Object.fromEntries(
          Array.from({ length: 64 }, (_, i) => [i + 1, { label: `F${i + 1}`, enabled: false }]),
        ),
      };
    }
  }

  const relays = [0, 1, 2].map((index) => ({
    index,
    header: `Relay ${index}`,
    holdOpen: false,
    description: `Gate ${index}`,
    time: index === 0 ? '05' : index === 1 ? '07' : '08',
  }));
  if (tracker2Enabled) {
    for (let index = 3; index <= 10; index++) {
      relays.push({
        index,
        header: `Relay ${index}`,
        holdOpen: false,
        description: `Expansion ${index}`,
        time: '',
      });
    }
  }
  if (tracker1Enabled) {
    for (let index = 11; index <= 18; index++) {
      relays.push({
        index,
        header: `Relay ${index}`,
        holdOpen: false,
        description: `Expansion ${index}`,
        time: '',
      });
    }
  }

  const base: PortalContent = {
    residents: [],
    vendors: [],
    residentSettings: { residentHeader: 'Residents', vendorHeader: 'Vendors' },
    systemInfo: {
      memory: options.memoryLabel ?? '3000 (Live)',
      talkTime: '1:00',
      digitsInDirCode: options.digitsInDirCode ?? '3',
      antiPassBackEnabled: false,
      serviceType: 'Data over IP',
      modelNumber: '1835',
      areaCodes: options.areaCodesLabel ?? '255 Area Codes',
      areaCodesOptions: options.areaCodesOptions ?? ['10 Area Codes', '255 Area Codes'],
      dialFirst: '',
      relays: ([0, 1, 2] as const).map((relayIndex) => ({
        relayIndex,
        momentary: '',
        hold: '',
        release: '',
        hold1Hr: '',
        postal: false,
        rotary: false,
        entryCodeFrom: '',
        entryCodeTo: '',
      })),
      transactionsEnabled: true,
      interfaceWith: false,
      trackerEnabled,
      multipleSystems: false,
      baudRate: '9600',
      timeZone: 'UTC',
    },
    holdOpen,
    securityLevels,
    antiPassBack: {
      mode: options.apbModeLabel ?? 'Off (Live)',
      modeOptions: options.apbModeOptions ?? [
        'Off (Live)',
        'Passive (Live)',
        'Active (Live)',
        'Trap (Live)',
      ],
      recordFacilityCounterEvery: options.apbCounterEveryLabel ?? 'Off (Live)',
      recordFacilityCounterEveryOptions: options.apbCounterEveryOptions ?? [
        'Off (Live)',
        'Every 15 Mins',
        'Every 30 Mins',
        'Every Hour',
      ],
      relaysIn: Object.fromEntries(Array.from({ length: 19 }, (_, r) => [r, false])),
      relaysOut: Object.fromEntries(Array.from({ length: 19 }, (_, r) => [r, false])),
      resyncAllDevices: false,
      enableResyncList: false,
      resyncList: ['', '', '', '', ''],
      resetFacilityCounter: false,
      facilityCounter: '',
      enableScheduledResyncAll: false,
      scheduledResyncDays: { ...NO_DAYS },
      scheduledResyncTime: '',
    },
    relaysConfig: {
      relays,
      tracker1Available: trackerEnabled,
      tracker1Enabled,
      tracker2Available: trackerEnabled,
      tracker2Enabled,
    },
    deviceAssociations: TEN_BLANK_DEVICE_ASSOCIATIONS.map((row) => ({ ...row })),
    facilityCodes: {
      enabled: false,
      codes: Array.from({ length: 10 }, (_, i) => ({ index: i + 1, value: '' })),
    },
    holidays: {
      holidaysForSecurityLevels: false,
      holidays: Array.from({ length: 32 }, (_, i) => ({
        seq: i + 1,
        name: `H${i + 1}`,
        month: '',
        day: '',
      })),
    },
    systemMessage: {
      mode: 'Single Line',
      singleLineMessage: 'WELCOME',
      singleLineInstructions: 'ENTER CODE',
      eightLineMessages: ['', '', '', ''],
      eightLineInstructions: ['', '', '', ''],
    },
    relayElevator: {
      matrix: Object.fromEntries(
        Array.from({ length: 19 }, (_, r) => [
          r,
          Object.fromEntries(Array.from({ length: 8 }, (_, e) => [e + 1, false])),
        ]),
      ),
    },
    elevatorReferences: Array.from({ length: 8 }, (_, i) => ({
      index: i + 1,
      text: '',
      elevators: Object.fromEntries(Array.from({ length: 8 }, (_, e) => [e + 1, false])),
    })),
    fetchedAt: '2026-12-30T00:00:00.000Z',
    ...options.overrides,
  };
  return base;
}
