/**
 * @module web/bridges/config-trial
 *
 * Bridge configuration trial lifecycle (start, status, reconnect verification, commit/revert/timeout).
 */
import crypto from 'node:crypto';
import * as dk from '../../index.ts';
import { logger } from '../../src/logging.ts';
import { CONFIG_TRIAL_TIMEOUT_MS, type BridgesDeps, type ConfigTrialStatus } from './helpers.ts';
import type { BridgeState } from './state.ts';

export function createConfigTrials(deps: BridgesDeps, state: BridgeState) {
  const { bridgeLinks, gateAlert, logged, store } = deps;
  const { configTrials, setClearConfigTrialHook } = state;

  async function finalizeConfigTrial(
    deviceId: string,
    outcome: 'committed' | 'reverted' | 'timed_out',
    errorText?: string,
  ): Promise<void> {
    const entry = configTrials.get(deviceId);
    if (!entry || entry.status !== 'pending') return;
    clearTimeout(entry.timer);
    entry.status = outcome;
    entry.finishedAt = new Date().toISOString();
    if (errorText) entry.error = errorText;

    const summary =
      outcome === 'committed'
        ? 'Bridge network change kept'
        : outcome === 'reverted'
          ? 'Bridge network change reverted after 300 s without reaching the server'
          : 'Bridge did not reconnect after a network change';

    await dk
      .addEvent(store, entry.gatePhone, {
        user: entry.user,
        action: 'bridge',
        summary,
      })
      .catch(logged('bridge', 'Config trial history failed'));

    if (outcome === 'reverted') {
      await gateAlert(
        entry.gatePhone,
        'Bridge network change reverted',
        summary,
        'gateFailures',
      ).catch(logged('bridge', 'Config trial revert alert failed'));
    }
  }

  function startConfigTrial(
    deviceId: string,
    opts: { user: string; gatePhone: string; fields: string[]; timeoutMs?: number },
  ): { trialId: string; trialSeconds: number } {
    const prev = configTrials.get(deviceId);
    if (prev) clearTimeout(prev.timer);

    const trialId = crypto.randomUUID();
    const timeoutMs = opts.timeoutMs ?? CONFIG_TRIAL_TIMEOUT_MS;
    const timer = setTimeout(() => {
      void finalizeConfigTrial(
        deviceId,
        'timed_out',
        'Bridge did not reconnect within 900 seconds.',
      );
    }, timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();

    configTrials.set(deviceId, {
      trialId,
      status: 'pending',
      startedAt: new Date().toISOString(),
      user: opts.user,
      gatePhone: opts.gatePhone,
      fields: [...opts.fields],
      connAtStart: bridgeLinks.connectionOf(deviceId),
      reconnected: false,
      checkingStatus: false,
      timer,
    });
    return { trialId, trialSeconds: 300 };
  }

  function getConfigTrial(deviceId: string): ConfigTrialStatus {
    const entry = configTrials.get(deviceId);
    if (!entry) return { status: 'none' };
    return {
      status: entry.status,
      trialId: entry.trialId,
      startedAt: entry.startedAt,
      ...(entry.finishedAt !== undefined && { finishedAt: entry.finishedAt }),
      ...(entry.error !== undefined && { error: entry.error }),
    };
  }

  async function checkTrialAfterReconnect(deviceId: string): Promise<void> {
    const entry = configTrials.get(deviceId);
    if (!entry || entry.status !== 'pending' || entry.checkingStatus) return;
    entry.checkingStatus = true;
    try {
      const status = await bridgeLinks.adminCall(deviceId, 'status_get', {});
      const lastChange = status.config?.lastChange;
      if (lastChange === 'committed') {
        await finalizeConfigTrial(deviceId, 'committed');
      } else if (lastChange === 'reverted') {
        await finalizeConfigTrial(
          deviceId,
          'reverted',
          'Bridge network change reverted after 300 s without reaching the server',
        );
      }
    } catch (err) {
      logger('bridge')
        .debug`Config trial reconnect check failed for ${deviceId}: ${(err as Error).message}`;
    } finally {
      const current = configTrials.get(deviceId);
      if (current === entry) entry.checkingStatus = false;
    }
  }

  function clearConfigTrial(deviceId: string): void {
    const entry = configTrials.get(deviceId);
    if (!entry) return;
    clearTimeout(entry.timer);
    configTrials.delete(deviceId);
  }

  setClearConfigTrialHook(clearConfigTrial);

  return {
    finalizeConfigTrial,
    startConfigTrial,
    getConfigTrial,
    checkTrialAfterReconnect,
    clearConfigTrial,
  };
}
export type ConfigTrials = ReturnType<typeof createConfigTrials>;
