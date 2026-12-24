/**
 * @module web/migrations
 *
 * Startup housekeeping run before the server listens.
 */
import * as dk from '../index.ts';
import type { Modules } from './modules.ts';
import { logger } from '../src/logging.ts';

/**
 * Run startup crash-recovery housekeeping.
 *
 * @param modules - Composed server modules (`context`, `auth`, `mail`, `editing`, `snapshots`, `jobs`).
 */
export async function runStartupMigrations(modules: Modules): Promise<void> {
  const { store } = modules.context;
  const abandoned = await dk.cleanupPendingGates(store);
  if (abandoned.length)
    logger('server')
      .warn`Cleaned up ${abandoned.length} abandoned pending gate add(s): ${abandoned.join(', ')}`;
}
