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
  await dk.run(store, "ALTER TABLE managed_gates ADD COLUMN IF NOT EXISTS conn_type TEXT NOT NULL DEFAULT 'dks_cellular'");
  for (const column of ['dks_phone TEXT', 'net_host TEXT', 'net_port INTEGER', 'serial_device TEXT', 'serial_baud INTEGER']) {
    await dk.run(store, `ALTER TABLE managed_gates ADD COLUMN IF NOT EXISTS ${column}`);
  }
  await dk.run(store, 'ALTER TABLE tx_pulls ADD COLUMN IF NOT EXISTS last_tx_marker TEXT');
  const abandoned = await dk.cleanupPendingGates(store);
  if (abandoned.length) logger('server').warn`Cleaned up ${abandoned.length} abandoned pending gate add(s): ${abandoned.join(', ')}`;
}
