/**
 * @module src/families/series1812
 *
 * `GateFamilyAdapter` for DoorKing 1812 Plus / Access Plus systems (boards `1971` / `1974`).
 * Wave 1 registers the family metadata, capability vector, image sizing (`6,144` bytes / `64`-byte blocks),
 * and stub codecs returning HTTP `501` until Wave 2 (binary/settings/directory/tx codecs) and
 * Wave 3 (DKS Cloud SOAP + direct TCP/RS-232 transports) implement each subsystem.
 */
import { httpError } from '../errors.ts';
import {
  SERIES1812_BUILT_IN_RELAYS, SERIES1812_ENTRY_CODE_DIGITS, SERIES1812_IMAGE_SIZE, SERIES1812_MAX_RELAYS,
} from '../gate-pull.ts';
import type { BoardFiles } from '../types.ts';
import type { GateFamilyAdapter } from './types.ts';

const SERIES1812_CACHE_FILES = ['data1812.bin'] as const;
const SERIES1812_BLOCK_SIZE = 64;
const SERIES1812_RECORD_SIZE = 13; // BITMAP-1812.md §5: ptr * 0xd + 5 (11-B payload + 2-B padding)
const SERIES1812_MAX_ENTRY_CODE_LENGTH = 8;
const SERIES1812_RELAY0_MOMENTARY_TONE_OFFSET = 0x0120; // SystemRelayTimes[0] + 0x10 Momentary tone (0..9, 0x0C=None)
const SERIES1812_EXPANSION_COUNT_OFFSET = 0x17c2; // RS-485 expansion relay count (0..6)
const SERIES1812_DEFAULT_EXPANSION_RELAYS = SERIES1812_MAX_RELAYS - SERIES1812_BUILT_IN_RELAYS;

const hex2 = (value: number): string => value.toString(16).padStart(2, '0');

function notImplemented(area: string): never {
  throw httpError(`DoorKing 1812 ${area} is not implemented yet.`, 501);
}

export const series1812Adapter: GateFamilyAdapter = {
  family: 'series1812',
  layout: '1812-flat',
  firmwareRange: null,
  models: [],
  familyRules: [],
  cacheFiles: SERIES1812_CACHE_FILES,
  blockSize: SERIES1812_BLOCK_SIZE,
  imageSizeBytes: SERIES1812_IMAGE_SIZE,

  sizeOk(name: string, base: Buffer, data: Buffer): boolean {
    return name === 'data1812.bin' && base.length === SERIES1812_IMAGE_SIZE && data.length === SERIES1812_IMAGE_SIZE;
  },

  settings: {
    decodeSettings() { return notImplemented('board settings codec'); },
    applySettingEdits() { return notImplemented('board settings codec'); },
    settingMetadataByKey() { return undefined; },
  },

  directory: {
    maxEntryCodeLength: SERIES1812_MAX_ENTRY_CODE_LENGTH,
    entryCodeDigits: SERIES1812_ENTRY_CODE_DIGITS,
    parseDirectory() { return notImplemented('directory codec'); },
    decodeWorking() { return notImplemented('working-copy codec'); },
    buildFiles() { return notImplemented('working-copy builder'); },
    extractWorkingSecrets() { return null; },
    withPointer(_base, _baseMode, built) { return built; },
    checkRoundTrip() { return notImplemented('round-trip verification'); },
    checkRebuild() { return notImplemented('rebuild verification'); },
    fileDifferences() { return notImplemented('binary diff'); },
    changeDetails() { return notImplemented('change details'); },
    unpackLocalSyncImage(image: Buffer): BoardFiles {
      if (image.length !== SERIES1812_IMAGE_SIZE) {
        throw new Error(`1812 board image must be ${SERIES1812_IMAGE_SIZE} bytes (got ${image.length})`);
      }
      return { 'data1812.bin': Buffer.from(image) };
    },
    packLocalSyncImage(files: BoardFiles): Buffer {
      const data = files['data1812.bin'];
      if (!Buffer.isBuffer(data) || data.length !== SERIES1812_IMAGE_SIZE) {
        throw new Error(`1812 board image needs a ${SERIES1812_IMAGE_SIZE}-byte data1812.bin (got ${data?.length ?? 'none'})`);
      }
      return Buffer.from(data);
    },
    summaryCounts() { return notImplemented('archive summary counts'); },
    phoneFields(raw: string) {
      const phone = String(raw ?? '').trim().slice(0, 20);
      return phone ? { phone, areaCode: '' } : null;
    },
    generateEntryCode() { return notImplemented('entry code generator'); },
    portalEligible(row) {
      return row.type === 'Resident' && !row.deviceOnly && (row.slotIndex === undefined || row.slotIndex < 50);
    },
    deviceSlotHolds(row) {
      return row.type === 'Device' || row.deviceOnly === true || (Boolean(row.devType) && row.devType !== 'access_code');
    },
    grantAccessDigit(files?: BoardFiles) {
      const data = files?.['data1812.bin'];
      if (!Buffer.isBuffer(data) || data.length <= SERIES1812_RELAY0_MOMENTARY_TONE_OFFSET) return '9';
      const tone = data[SERIES1812_RELAY0_MOMENTARY_TONE_OFFSET];
      return tone <= 9 ? String(tone) : '9';
    },
  },

  transactions: {
    recordSize: SERIES1812_RECORD_SIZE,
    parseRaw() { return notImplemented('transaction record parser'); },
    orderPull() { return notImplemented('transaction pull ordering'); },
    decodeEvent() { return notImplemented('transaction event decoder'); },
    decodeRelayNumbers() { return []; },
    hasValidDate() { return false; },
    recordTime() { return 0; },
    hour24(record) {
      return Number.isInteger(record.hour) && record.hour >= 0 && record.hour <= 23 ? record.hour : null;
    },
    dedupKey(raw: string) {
      return raw.slice(0, 22);
    },
    minuteRawPrefix({ month, day, minute }) {
      return `${hex2(month)}${hex2(day)}${hex2(minute)}`;
    },
    hiddenRawPatterns: [],
    buildTxMarker() { return null; },
  },

  relays: {
    maxRelays: SERIES1812_MAX_RELAYS,
    builtInRelays: SERIES1812_BUILT_IN_RELAYS,
    parseStatus() { return notImplemented('relay status codec'); },
    relayLabels() { return {}; },
    openableRelays(base, _prefs, caps): number[] {
      const data = base?.['data1812.bin'];
      const raw = Buffer.isBuffer(data) && data.length > SERIES1812_EXPANSION_COUNT_OFFSET
        ? data[SERIES1812_EXPANSION_COUNT_OFFSET]
        : SERIES1812_DEFAULT_EXPANSION_RELAYS;
      const expansion = raw <= SERIES1812_DEFAULT_EXPANSION_RELAYS ? raw : SERIES1812_DEFAULT_EXPANSION_RELAYS;
      return Array.from({ length: SERIES1812_BUILT_IN_RELAYS + expansion }, (_, i) => i)
        .filter((relay) => (relay !== 0 || caps.supportsRelay0) && relay < caps.maxRelays);
    },
    commandRelays(): number[] {
      return [];
    },
  },

  transports: {
    createTransport() { return notImplemented('gate transport'); },
  },
};
