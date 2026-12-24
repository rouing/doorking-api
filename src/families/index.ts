/**
 * @module src/families
 *
 * Registry of DoorKing hardware family adapters (`series30`, `series4e` and `series1812`).
 */
import type { AreaCodeMode, BoardFiles, BoardInfo, SystemFamily } from '../types.ts';
import { httpError } from '../errors.ts';
import { boardNoticesFor1812 } from '../settings-1812.ts';
import { series30Adapter, fromBoardBuffers, toBoardBuffers } from './series30.ts';
import { series1812Adapter } from './series1812.ts';
import { series4eAdapter } from './series4e.ts';
import type { GateFamilyAdapter } from './types.ts';

export type {
  DirectoryBulkAction,
  DirectoryBulkResult,
  DirectoryCreateResult,
  DirectoryDuplicate,
  DirectoryEditorSnapshot,
  DirectoryImportResult,
  FamilyApplySettingsResult,
  FamilyBuildOptions,
  FamilyDirectoryCodec,
  FamilyRebuildResult,
  FamilyRelayCodec,
  FamilyRoundTripResult,
  FamilySettingsCodec,
  FamilyTransactionCodec,
  FamilyTransportFactory,
  GateFamilyAdapter,
  RelayStatus,
} from './types.ts';
export { series30Adapter, series4eAdapter, series1812Adapter, fromBoardBuffers, toBoardBuffers };

const ADAPTERS: Record<SystemFamily, GateFamilyAdapter> = {
  series30: series30Adapter,
  series4e: series4eAdapter,
  series1812: series1812Adapter,
};

/**
 * Resolves the `GateFamilyAdapter` for `systemFamily`.
 *
 * @param systemFamily - Hardware family (`'series30'`, `'series4e'` or `'series1812'`).
 * @returns The matching adapter.
 */
export function getFamilyAdapter(systemFamily: SystemFamily): GateFamilyAdapter {
  return ADAPTERS[systemFamily];
}

/**
 * Extracts a `BoardFiles` map (`'data'` or `'base'`) for `adapter.cacheFiles` from a cached file record.
 *
 * @param adapter - Target gate family adapter.
 * @param cacheFiles - Cached files keyed by filename (each holding `{ data, base }`).
 * @param which - Which copy to extract (`'data'` for working copy, `'base'` for last-pulled copy).
 * @returns Map of each `adapter.cacheFiles` entry to its `Buffer`.
 * @throws Error if any expected cache file is missing.
 */
export function extractFiles(
  adapter: GateFamilyAdapter,
  cacheFiles: Record<string, { data: Buffer; base: Buffer }>,
  which: 'data' | 'base',
): BoardFiles {
  const out: BoardFiles = {};
  for (const name of adapter.cacheFiles) {
    const entry = cacheFiles[name];
    if (!entry || !Buffer.isBuffer(entry[which])) {
      throw new Error(`Missing ${which} cache file "${name}" for ${adapter.family}`);
    }
    out[name] = entry[which];
  }
  return out;
}

/**
 * The area-code mode of the copy `extractFiles` takes from the same record (`mode` of the working copy, `baseMode` of
 * the last-pulled copy; every file of a copy carries the same one).
 *
 * @param adapter - Target gate family adapter.
 * @param cacheFiles - Cached files keyed by filename (each holding `{ mode, baseMode }`).
 * @param which - Which copy (`'data'` for working copy, `'base'` for last-pulled copy).
 * @returns The copy's area-code mode, or `null` when not recorded.
 */
export function extractMode(
  adapter: GateFamilyAdapter,
  cacheFiles: Record<string, { mode: AreaCodeMode | null; baseMode: AreaCodeMode | null }>,
  which: 'data' | 'base',
): AreaCodeMode | null {
  const firstKey = adapter.cacheFiles[0];
  const entry = firstKey ? cacheFiles[firstKey] : undefined;
  if (!entry) return null;
  return which === 'data' ? entry.mode : entry.baseMode;
}

// Throws HTTP 409 when the gate's working files contain duplicate directory codes, entry codes, or credentials.
export function refuseDuplicates(
  adapter: GateFamilyAdapter,
  files: BoardFiles,
  mode: AreaCodeMode | null,
): void {
  const dups = adapter.directory.findDuplicates(files, mode);
  if (dups.length) {
    throw httpError(
      `Fix these before sending: ${dups.map((duplicate) => duplicate.text).join('; ')}`,
      409,
      'SEND_BLOCKED_DUPLICATES',
    );
  }
}

// Returns a copy of `boardInfo` with server-computed compatibility `notices` attached for `systemFamily`, or `null` when absent.
export function attachBoardNotices(
  boardInfo: BoardInfo | null | undefined,
  systemFamily: SystemFamily,
): BoardInfo | null {
  if (!boardInfo) return null;
  return {
    ...boardInfo,
    notices: systemFamily === 'series1812' ? boardNoticesFor1812(boardInfo) : [],
  };
}
