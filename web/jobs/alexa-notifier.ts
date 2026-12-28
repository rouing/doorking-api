/**
 * @module web/jobs/alexa-notifier
 *
 * Unified Alexa Event Gateway notifier: serializes per-gate `ChangeReport` delivery from authoritative
 * `relay_timers` hold rows, tracks opener causes and last reported state, and delivers deferred async
 * `Alexa.Response` / `Alexa.ErrorResponse` events.
 */
import * as dk from '../../index.ts';
import { deriveAlexaEndpointId } from '../../src/alexa-endpoints.ts';
import { logger } from '../../src/logging.ts';
import type { ContextModule, Gate } from '../context.ts';

const MAX_DELIVERY_CONCURRENCY = 8;

type ReportedLockState = 'LOCKED' | 'UNLOCKED' | 'UNKNOWN';

interface RelayStateObservation {
  phone: string;
  heldRelays: ReadonlySet<number>;
  sampledAt: string;
  targetRelays: ReadonlySet<number>;
  causeByRelay: ReadonlyMap<number, dk.AlexaChangeCause>;
}

export interface NotifyRelayStateOptions {
  relays?: readonly number[];
  cause?: dk.AlexaChangeCause;
  recordCause?: dk.AlexaChangeCause;
  useOpenerCause?: boolean;
}

export type DeferredOutcome =
  { ok: true; sampledAt: string } | { ok: false; status: number; code?: string };

export interface DeferredResultParams {
  grantId: string;
  correlationToken: string;
  endpointId: string;
  outcome: DeferredOutcome;
}

export interface AlexaNotifier {
  notifyRelayState: (gate: Pick<Gate, 'phoneNumber'>, opts?: NotifyRelayStateOptions) => void;
  sendDeferredResult: (params: DeferredResultParams) => void;
  alexaEventsIdle: (timeoutMs?: number) => Promise<void>;
}

/**
 * Creates the server's Alexa Event Gateway notifier module.
 *
 * @param context - Shared server context.
 * @returns Notifier helpers and bounded shutdown drain (`alexaEventsIdle`).
 */
export function createAlexaNotifier(context: ContextModule): AlexaNotifier {
  const {
    alexaAuthorizeRelay,
    alexaEventFetch,
    alexaTiming,
    config,
    isAlexaEnabled,
    isAlexaEventsConfigured,
    store,
  } = context;

  const captureChains = new Map<string, Promise<void>>();
  const deliveryChains = new Map<string, Promise<void>>();
  const inFlight = new Set<Promise<void>>();
  const openerCause = new Map<string, dk.AlexaChangeCause>();
  const lastReportedState = new Map<string, ReportedLockState>();

  let activeDeliveries = 0;
  const deliveryWaiters: Array<() => void> = [];

  const eventsActive = (): boolean => isAlexaEnabled() && isAlexaEventsConfigured();

  const httpOpts = (): dk.AlexaEventHttpOptions => ({
    fetchImpl: alexaEventFetch,
    retryDelayMs: alexaTiming?.eventRetryDelayMs,
    timeoutMs: alexaTiming?.eventTimeoutMs,
    log: (msg) => logger('gate').warn`${msg}`,
  });

  function clearGrantState(grantId: string): void {
    const prefix = `${grantId}:`;
    for (const key of lastReportedState.keys()) {
      if (key.startsWith(prefix)) lastReportedState.delete(key);
    }
  }

  function trackTask(work: Promise<void>): void {
    inFlight.add(work);
    void work.finally(() => {
      inFlight.delete(work);
    });
  }

  async function withDeliverySlot<T>(fn: () => Promise<T>): Promise<T> {
    if (activeDeliveries >= MAX_DELIVERY_CONCURRENCY) {
      const { promise, resolve } = Promise.withResolvers<void>();
      deliveryWaiters.push(resolve);
      await promise;
    }
    activeDeliveries += 1;
    try {
      return await fn();
    } finally {
      activeDeliveries -= 1;
      deliveryWaiters.shift()?.();
    }
  }

  async function deliverObservation(
    obs: RelayStateObservation,
    grant: dk.AlexaEventGrantRecipient,
  ): Promise<void> {
    if (!eventsActive()) return;
    const liveGrant = await dk.findLiveAlexaEventGrant(store, grant.grantId);
    if (!liveGrant) {
      clearGrantState(grant.grantId);
      return;
    }

    const candidates = new Set<number>(obs.targetRelays);
    const grantGatePrefix = `${grant.grantId}:${obs.phone}:`;
    for (const [key, state] of lastReportedState) {
      if (key.startsWith(grantGatePrefix) && (state === 'UNLOCKED' || state === 'UNKNOWN')) {
        candidates.add(Number(key.slice(grantGatePrefix.length)));
      }
    }

    for (const relay of candidates) {
      const auth = await alexaAuthorizeRelay(grant.username, obs.phone, relay, {
        authClass: grant.authClass,
        scopes: grant.scopes,
        consentedRelays: grant.relays,
      });
      if (!auth.allowed) continue;

      const currentState: 'LOCKED' | 'UNLOCKED' = obs.heldRelays.has(relay) ? 'UNLOCKED' : 'LOCKED';
      const stateKey = `${grant.grantId}:${obs.phone}:${relay}`;
      const prevState = lastReportedState.get(stateKey);
      if (prevState === currentState) continue;

      const cause = obs.causeByRelay.get(relay) ?? 'APP_INTERACTION';
      const endpointId = deriveAlexaEndpointId(store.key, grant.username, obs.phone, relay);
      // Invalidate before awaiting so a rejected send never leaves a stale LOCKED/UNLOCKED entry.
      lastReportedState.set(stateKey, 'UNKNOWN');
      const res = await dk.sendAlexaEvent(
        store,
        config,
        grant.grantId,
        (lwaAccessToken) =>
          dk.buildAlexaChangeReportEvent({
            endpointId,
            lwaAccessToken,
            lockState: currentState,
            cause,
            sampledAt: obs.sampledAt,
          }),
        httpOpts(),
      );
      if (res.skipped) return;
      if (res.unlinked || res.invalidGrant) {
        clearGrantState(grant.grantId);
        break;
      }
      if (res.ok) lastReportedState.set(stateKey, currentState);
    }
  }

  async function captureAndEnqueue(phone: string, opts?: NotifyRelayStateOptions): Promise<void> {
    if (!eventsActive()) return;
    const holds = await dk.listRelayHolds(store, phone);
    const sampledAt = new Date().toISOString();
    const heldRelays = new Set(holds.map((h) => h.relay));
    const optRelays = opts?.relays ?? [];

    if (opts?.recordCause) {
      for (const relay of optRelays) {
        openerCause.set(`${phone}:${relay}`, opts.recordCause);
      }
    }

    const targetRelays = new Set<number>(optRelays);
    for (const r of heldRelays) targetRelays.add(r);
    const causeByRelay = new Map<number, dk.AlexaChangeCause>();
    for (const r of targetRelays) {
      const cause =
        !opts?.useOpenerCause && opts?.cause && optRelays.includes(r)
          ? opts.cause
          : (openerCause.get(`${phone}:${r}`) ?? 'APP_INTERACTION');
      causeByRelay.set(r, cause);
    }

    const causePrefix = `${phone}:`;
    for (const key of openerCause.keys()) {
      if (!key.startsWith(causePrefix)) continue;
      const relay = Number(key.slice(causePrefix.length));
      if (!heldRelays.has(relay)) openerCause.delete(key);
    }

    const recipients = (await dk.listAlexaEventGrantRecipients(store)).filter(
      (grant) => (grant.relays[phone] ?? []).length > 0,
    );
    const observation: RelayStateObservation = {
      phone,
      heldRelays,
      sampledAt,
      targetRelays,
      causeByRelay,
    };

    for (const grant of recipients) {
      const queueKey = `${phone}:${grant.grantId}`;
      const prevDelivery = deliveryChains.get(queueKey) ?? Promise.resolve();
      const nextDelivery = prevDelivery
        .catch(() => {})
        .then(() => withDeliverySlot(() => deliverObservation(observation, grant)))
        .catch((err: unknown) => {
          logger('gate').warn`Gate ${phone}: Alexa ChangeReport failed: ${(err as Error).message}`;
        });
      deliveryChains.set(queueKey, nextDelivery);
      void nextDelivery.finally(() => {
        if (deliveryChains.get(queueKey) === nextDelivery) deliveryChains.delete(queueKey);
      });
      // Track delivery before capture settles so alexaEventsIdle never sees a gap between phases.
      trackTask(nextDelivery);
    }
  }

  function notifyRelayState(gate: Pick<Gate, 'phoneNumber'>, opts?: NotifyRelayStateOptions): void {
    if (!eventsActive()) return;
    const phone = dk.phoneDigits(gate.phoneNumber);
    const prev = captureChains.get(phone) ?? Promise.resolve();
    const next = prev
      .catch(() => {})
      .then(() => captureAndEnqueue(phone, opts))
      .catch((err: unknown) => {
        logger('gate').warn`Gate ${phone}: Alexa ChangeReport failed: ${(err as Error).message}`;
      });
    captureChains.set(phone, next);
    void next.finally(() => {
      if (captureChains.get(phone) === next) captureChains.delete(phone);
    });
    trackTask(next);
  }

  function sendDeferredResult(params: DeferredResultParams): void {
    if (!eventsActive()) return;
    const work = (async () => {
      const res = await dk.sendAlexaEvent(
        store,
        config,
        params.grantId,
        (lwaAccessToken) => {
          if (params.outcome.ok) {
            return dk.buildAlexaAsyncResponseEvent({
              correlationToken: params.correlationToken,
              endpointId: params.endpointId,
              lwaAccessToken,
              lockState: 'UNLOCKED',
              sampledAt: params.outcome.sampledAt,
            });
          }
          const mapped = dk.mapDoorKingErrorToAlexa(params.outcome.status, params.outcome.code);
          return dk.buildAlexaAsyncErrorEvent({
            correlationToken: params.correlationToken,
            endpointId: params.endpointId,
            lwaAccessToken,
            errorType: mapped.type,
            message: mapped.message,
            extraPayload: mapped.extraPayload,
          });
        },
        httpOpts(),
      );
      if (res.unlinked || res.invalidGrant) clearGrantState(params.grantId);
    })().catch((err: unknown) => {
      logger('gate')
        .warn`Alexa deferred response failed for ${params.endpointId}: ${(err as Error).message}`;
    });
    trackTask(work);
  }

  async function alexaEventsIdle(timeoutMs = 5000): Promise<void> {
    if (!inFlight.size) return;
    const deadline = Date.now() + timeoutMs;
    while (inFlight.size > 0) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) return;
      const delay = Promise.withResolvers<void>();
      const timer = setTimeout(delay.resolve, remaining);
      timer.unref();
      try {
        await Promise.race([Promise.allSettled([...inFlight]), delay.promise]);
      } finally {
        clearTimeout(timer);
      }
    }
  }

  return { notifyRelayState, sendDeferredResult, alexaEventsIdle };
}
