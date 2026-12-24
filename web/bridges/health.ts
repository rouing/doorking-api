/**
 * @module web/bridges/health
 *
 * Bridge alert/history helpers, offline sweep, and graceful shutdown.
 */
import * as dk from '../../index.ts';
import { OFFLINE_ALERT_MS, SHUTDOWN_TERMINATE_MS, type BridgesDeps } from './helpers.ts';
import type { BridgeState } from './state.ts';

export function createBridgeHealth(deps: BridgesDeps, state: BridgeState) {
  const { bridgeLinks, config, gateAlert, logged, store } = deps;
  const {
    allSockets,
    configTrials,
    isInStartupGrace,
    lastAuthFailHistoryAt,
    lastDupHistoryAt,
    lastRadioAlertAt,
    offlineAlertSent,
    offlineSince,
    setStopping,
    startedAt,
  } = state;

  async function maybeRecordDupHistory(
    deviceId: string,
    gatePhone: string | null | undefined,
  ): Promise<void> {
    if (!gatePhone) return;
    const now = Date.now();
    const prev = lastDupHistoryAt.get(deviceId);
    if (prev !== undefined && now - prev < 3600_000) return;
    lastDupHistoryAt.set(deviceId, now);
    await dk
      .addEvent(store, gatePhone, {
        user: 'app',
        action: 'bridge',
        summary: `Two connections used bridge device ${dk.displayIdOf(deviceId)} at once`,
      })
      .catch(logged('bridge', 'Duplicate connection history failed'));
  }

  async function maybeRecordAuthFailHistory(
    deviceId: string,
    gatePhone: string | null | undefined,
  ): Promise<void> {
    if (!gatePhone) return;
    const now = Date.now();
    const prev = lastAuthFailHistoryAt.get(deviceId);
    if (prev !== undefined && now - prev < 3600_000) return;
    lastAuthFailHistoryAt.set(deviceId, now);
    await dk
      .addEvent(store, gatePhone, {
        user: 'app',
        action: 'bridge',
        summary: `Failed bridge sign-in for ${dk.displayIdOf(deviceId)}`,
      })
      .catch(logged('bridge', 'Auth failure history failed'));
  }

  async function maybeSendRadioCommandModeAlert(deviceId: string): Promise<void> {
    const now = Date.now();
    const prev = lastRadioAlertAt.get(deviceId);
    if (prev !== undefined && now - prev < 24 * 3600_000) return;
    const row = await dk.getBridgeDevice(store, deviceId).catch(() => null);
    if (!row?.gate_phone) return;
    lastRadioAlertAt.set(deviceId, now);
    await dk
      .clearRadioSettings(store, deviceId)
      .catch(logged('bridge', 'Clear radio settings failed'));
    await gateAlert(
      row.gate_phone,
      'Gate radio may be in command mode',
      `"${row.name}" forwarded a byte sequence that can switch its radio into command mode. Use Recover radio in System Settings → Bridge.`,
      'gateFailures',
    ).catch(logged('bridge', 'Radio command mode alert failed'));
  }

  async function checkOffline(): Promise<void> {
    if (state.isStopping() || !config.transports.bridge.enabled) return;
    const rows = await dk.all<{
      phone: string;
      id: string;
      name: string;
      last_seen_at: string | null;
    }>(
      store,
      `SELECT g.phone, b.id, b.name, b.last_seen_at
         FROM managed_gates g
         JOIN bridge_devices b ON b.id = g.bridge_device
        WHERE b.revoked_at IS NULL`,
      [],
    );
    const now = Date.now();
    for (const row of rows) {
      if (bridgeLinks.isOnline(row.id)) continue;
      let since = offlineSince.get(row.id);
      if (since === undefined) {
        since = startedAt;
        offlineSince.set(row.id, since);
      }
      if (isInStartupGrace()) continue;
      if (now - since >= OFFLINE_ALERT_MS && !offlineAlertSent.has(row.id)) {
        offlineAlertSent.add(row.id);
        const timeText = row.last_seen_at
          ? new Date(row.last_seen_at).toISOString()
          : new Date(since).toISOString();
        await gateAlert(
          row.phone,
          'Gate bridge offline',
          `"${row.name}" has been offline since ${timeText}. Pulls, sends, relays and scheduled transfers fail until it reconnects.`,
          'gateFailures',
        ).catch(logged('bridge', 'Offline alert failed'));
      }
    }
  }

  function beginStop(): void {
    setStopping(true);
  }

  function closeAll(code: number = dk.BRIDGE_CLOSE_CODES.SERVICE_RESTART): void {
    setStopping(true);
    for (const entry of configTrials.values()) {
      clearTimeout(entry.timer);
    }
    for (const ws of [...allSockets]) {
      try {
        ws.close(code);
      } catch {
        ws.terminate();
      }
    }
    const timer = setTimeout(() => {
      for (const ws of [...allSockets]) {
        if (ws.readyState !== ws.CLOSED) {
          ws.terminate();
        }
      }
    }, SHUTDOWN_TERMINATE_MS);
    if (typeof timer.unref === 'function') timer.unref();
  }

  return {
    maybeRecordDupHistory,
    maybeRecordAuthFailHistory,
    maybeSendRadioCommandModeAlert,
    checkOffline,
    beginStop,
    closeAll,
  };
}
export type BridgeHealth = ReturnType<typeof createBridgeHealth>;
