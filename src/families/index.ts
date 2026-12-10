/**
 * @module src/families
 *
 * Registry of DoorKing hardware family adapters (`series30` and `series1812`).
 */
import type { BoardFiles, SystemFamily } from '../types.ts';
import { series30Adapter, fromBoardBuffers, toBoardBuffers } from './series30.ts';
import { series1812Adapter } from './series1812.ts';
import type { GateFamilyAdapter } from './types.ts';

export type {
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
export { series30Adapter, series1812Adapter, fromBoardBuffers, toBoardBuffers };

const ADAPTERS: Record<SystemFamily, GateFamilyAdapter> = {
  series30: series30Adapter,
  series1812: series1812Adapter,
};

/**
 * Resolves the `GateFamilyAdapter` for `systemFamily`.
 *
 * @param systemFamily - Hardware family (`'series30'` or `'series1812'`).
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
