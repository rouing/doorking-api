/**
 * @module web/jobs/resident-open
 *
 * Shared resident gate-opening service used by both the Resident Portal ("Buzz Me In") and Alexa Smart Home
 * unlock directives, enforcing one shared per-resident cooldown, audit rows, SSE updates, and webhooks.
 */
import * as dk from '../../index.ts';
import type { GatePrefs, PortalEvent } from '../../src/types.ts';
import { logger } from '../../src/logging.ts';
import type { ContextModule, Gate } from '../context.ts';
import type { WebhooksModule } from '../webhooks.ts';
import type { Transfers } from './transfers.ts';

export const BUZZ_COOLDOWN_MS = 30_000;

export type ResidentOpenDeps = Pick<
  ContextModule,
  'effectiveRelayLabels' | 'gateEvents' | 'logged' | 'store'
> &
  Pick<Transfers, 'jobStatusFor' | 'pulseRelay'> &
  Pick<WebhooksModule, 'emitWebhook'>;

export interface OpenGateForResidentParams {
  gate: Gate;
  username: string;
  directoryCode: string;
  relay: number;
  pulseSeconds: number;
  source: 'portal' | 'alexa';
  prefs?: GatePrefs;
  notAfter?: number;
  onDispatched?: () => void;
}

export interface ResidentOpenModule {
  remainingBuzzCooldownSeconds: (phone: string, username: string, now?: number) => number;
  openGateForResident: (
    params: OpenGateForResidentParams,
  ) => Promise<{ alreadyOpen: boolean; cooldownSeconds: number; event: PortalEvent }>;
}

export function createResidentOpen(deps: ResidentOpenDeps): ResidentOpenModule {
  const { effectiveRelayLabels, emitWebhook, gateEvents, jobStatusFor, logged, pulseRelay, store } =
    deps;

  // Shared per-resident cooldown tracker (key: `${phone}:${username}` -> last buzz ms).
  const lastBuzzAt = new Map<string, number>();

  function pruneBuzzCooldowns(now = Date.now()): void {
    for (const [k, at] of lastBuzzAt) if (at + BUZZ_COOLDOWN_MS <= now) lastBuzzAt.delete(k);
  }

  function restoreBuzzCooldown(key: string, prevBuzz: number): void {
    if (prevBuzz) {
      lastBuzzAt.set(key, prevBuzz);
      return;
    }
    lastBuzzAt.delete(key);
  }

  function remainingBuzzCooldownSeconds(phone: string, username: string, now = Date.now()): number {
    const last = lastBuzzAt.get(`${phone}:${username}`) || 0;
    return Math.max(0, Math.ceil((last + BUZZ_COOLDOWN_MS - now) / 1000));
  }

  async function openGateForResident(
    params: OpenGateForResidentParams,
  ): Promise<{ alreadyOpen: boolean; cooldownSeconds: number; event: PortalEvent }> {
    const { gate, username, directoryCode, relay, pulseSeconds, source, notAfter, onDispatched } =
      params;
    const status = jobStatusFor(gate);
    if (!status.available) {
      if (status.busyReason === 'offline') {
        throw dk.httpError(dk.BRIDGE_OFFLINE_RESIDENT, 503, 'BRIDGE_OFFLINE');
      }
      throw dk.httpError(
        `The gate is currently ${status.busyReason || 'busy'}${status.percent !== null ? ` (${status.percent}%)` : ''}. Try again once it finishes.`,
        409,
        'GATE_BUSY',
      );
    }

    const labels = await effectiveRelayLabels(gate, params.prefs ? { prefs: params.prefs } : {});
    const relayName = labels[String(relay)] || `Relay ${relay}`;

    const now = Date.now();
    pruneBuzzCooldowns(now);
    const key = `${gate.phoneNumber}:${username}`;
    const prevBuzz = lastBuzzAt.get(key) || 0;
    const waitSec = Math.ceil((prevBuzz + BUZZ_COOLDOWN_MS - now) / 1000);
    if (waitSec > 0) {
      throw Object.assign(
        dk.httpError(
          `Please wait ${waitSec} seconds before opening the gate again.`,
          429,
          'RATE_LIMIT_EXCEEDED',
        ),
        { cooldownSeconds: waitSec },
      );
    }

    lastBuzzAt.set(key, now);
    const eventType = source === 'alexa' ? 'Alexa Open' : 'Portal Open';
    const cause: dk.AlexaChangeCause = source === 'alexa' ? 'VOICE_INTERACTION' : 'APP_INTERACTION';

    try {
      const res = await pulseRelay(gate, relay, pulseSeconds, { notAfter, onDispatched, cause });
      if (res.alreadyOpen) restoreBuzzCooldown(key, prevBuzz);
      const cooldownSeconds = res.alreadyOpen ? 0 : Math.ceil(BUZZ_COOLDOWN_MS / 1000);
      if (!res.alreadyOpen) {
        gateEvents.emit(gate.phoneNumber, { type: 'status', status: jobStatusFor(gate) });
      }
      const onAuditErr = logged('gate', `Gate ${gate.phoneNumber}: post-pulse audit write failed`);
      const ev = (await dk
        .recordPortalEvent(store, {
          phone: gate.phoneNumber,
          directoryCode,
          username,
          relay,
          eventType,
          result: 'done',
        })
        .catch(onAuditErr)) ?? {
        id: 0,
        phone: dk.phoneDigits(gate.phoneNumber),
        directoryCode,
        username,
        relay,
        eventType,
        access: 'Admit',
        ts: new Date().toISOString(),
        result: 'done' as const,
        error: null,
      };
      await dk
        .addEvent(store, gate.phoneNumber, {
          user: username,
          action: 'relay',
          result: 'done',
          summary: res.alreadyOpen
            ? `${eventType} (${relayName}) by unit ${directoryCode} (already open)`
            : `${eventType} (${relayName}) by unit ${directoryCode}`,
        })
        .catch(onAuditErr);
      emitWebhook(gate.phoneNumber, 'relay.changed', {
        actor: username,
        source,
        directoryCode,
        relay,
        alreadyOpen: res.alreadyOpen,
      });
      logger('gate')
        .info`Gate ${gate.phoneNumber}: ${eventType} (${relayName}) by ${username} (unit ${directoryCode})`;
      return { alreadyOpen: res.alreadyOpen, cooldownSeconds, event: ev };
    } catch (err) {
      restoreBuzzCooldown(key, prevBuzz);
      const failure = dk.gateCallFailure(err);
      const msg = dk.isDirectConnType(gate.connType)
        ? dk.residentGateFailure(failure.status, failure.error, gate.connType)
        : failure.error;
      if (failure.status !== 409) {
        const onAuditErr = logged('gate', `Gate ${gate.phoneNumber}: failed buzz audit write`);
        await dk
          .recordPortalEvent(store, {
            phone: gate.phoneNumber,
            directoryCode,
            username,
            relay,
            eventType,
            result: 'failed',
            error: msg,
          })
          .catch(onAuditErr);
        await dk
          .addEvent(store, gate.phoneNumber, {
            user: username,
            action: 'relay',
            result: 'failed',
            error: msg,
            summary: `${eventType} (${relayName}) by unit ${directoryCode}`,
          })
          .catch(onAuditErr);
      }
      throw err;
    }
  }

  return { remainingBuzzCooldownSeconds, openGateForResident };
}
