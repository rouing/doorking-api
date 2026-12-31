/**
 * @module web/jobs/alexa-notifier
 *
 * Unified Alexa Event Gateway notifier: serializes per-gate `ChangeReport` delivery from authoritative
 * `relay_timers` hold rows, tracks opener causes and last reported state, and delivers deferred async
 * `Alexa.Response` / `Alexa.ErrorResponse` events.
 */
import crypto from 'node:crypto';
import * as dk from '../../index.ts';
import { deriveAlexaEndpointId } from '../../src/alexa-endpoints.ts';
import { logger } from '../../src/logging.ts';
import type { ContextModule, Gate } from '../context.ts';

const MAX_DELIVERY_CONCURRENCY = 8;
const OUTBOX_RETRY_MINUTES = [1, 5, 15, 60] as const;

type ReportedLockState = 'LOCKED' | 'UNLOCKED';

interface OutboxPayload {
  sampledAt: string;
  lockState: 'LOCKED' | 'UNLOCKED';
  cause: dk.AlexaChangeCause;
  relay: number;
  phone: string;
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
  drainAlexaOutbox: () => Promise<void>;
  alexaEventsIdle: (timeoutMs?: number) => Promise<boolean>;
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

  const workerId = crypto.randomUUID();
  const hasDb = Boolean(
    store && typeof store === 'object' && 'pool' in store && store.pool !== null,
  );
  const captureChains = new Map<string, Promise<void>>();
  const inFlight = new Set<Promise<void>>();
  const openerCause = new Map<string, dk.AlexaChangeCause>();
  const lastReportedState = new Map<string, ReportedLockState>();
  const uncertainStates = new Set<string>();

  let activeDeliveries = 0;
  const deliveryWaiters: Array<() => void> = [];
  let drainingPromise: Promise<void> | null = null;
  let drainAgain = false;
  let lastSampledMs = 0;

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
    for (const key of uncertainStates) {
      if (key.startsWith(prefix)) uncertainStates.delete(key);
    }
  }

  function trackTask(work: Promise<void>): void {
    inFlight.add(work);
    void work.finally(() => {
      inFlight.delete(work);
    });
  }

  // DM-04/A-8: hand the slot straight to the next waiter without decrementing so concurrency never overshoots.
  async function withDeliverySlot<T>(fn: () => Promise<T>): Promise<T> {
    if (activeDeliveries >= MAX_DELIVERY_CONCURRENCY) {
      const { promise, resolve } = Promise.withResolvers<void>();
      deliveryWaiters.push(resolve);
      await promise;
    } else {
      activeDeliveries += 1;
    }
    try {
      return await fn();
    } finally {
      const next = deliveryWaiters.shift();
      if (next) {
        next();
      } else {
        activeDeliveries -= 1;
      }
    }
  }

  function parseOutboxPayload(raw: unknown): OutboxPayload | null {
    if (!raw || typeof raw !== 'object') return null;
    const obj = raw as Record<string, unknown>;
    const lockState =
      obj.lockState === 'UNLOCKED' || obj.lockState === 'LOCKED' ? obj.lockState : null;
    const sampledAt = typeof obj.sampledAt === 'string' ? obj.sampledAt : '';
    const cause =
      typeof obj.cause === 'string' ? (obj.cause as dk.AlexaChangeCause) : 'APP_INTERACTION';
    const relay = typeof obj.relay === 'number' ? obj.relay : NaN;
    const phone = typeof obj.phone === 'string' ? obj.phone : '';
    if (!lockState || !sampledAt || !Number.isInteger(relay) || !phone) return null;
    return { sampledAt, lockState, cause, relay, phone };
  }

  async function processOutboxRow(row: dk.AlexaEventOutboxRow): Promise<void> {
    const heartbeat = setInterval(() => {
      void dk.renewAlexaEventLease(store, row.id, workerId).catch(() => {});
    }, 20_000);
    heartbeat.unref();
    let sendAttempted = false;
    let currentStateKey: string | null = null;
    try {
      if (!eventsActive()) {
        await dk.markAlexaEventRetry(
          store,
          row.id,
          workerId,
          new Date(Date.now() + 60_000),
          'Events inactive',
        );
        return;
      }
      const payload = parseOutboxPayload(row.payload);
      if (!payload) {
        await dk.markAlexaEventFailed(store, row.id, workerId, 'Invalid outbox payload');
        return;
      }
      const grant = await dk.getAlexaEventGrantRecipient(store, row.grant_id);
      if (!grant) {
        clearGrantState(row.grant_id);
        await dk.markAlexaEventFailed(store, row.id, workerId, 'Grant not found or expired');
        return;
      }
      if (
        await dk.hasNewerAlexaEvent(store, {
          id: row.id,
          grantId: row.grant_id,
          phone: row.phone,
          relay: row.relay,
          attempts: row.attempts,
        })
      ) {
        await dk.markAlexaEventSent(store, row.id, workerId);
        return;
      }
      const auth = await alexaAuthorizeRelay(grant.username, payload.phone, payload.relay, {
        authClass: grant.authClass,
        scopes: grant.scopes,
        consentedRelays: grant.relays,
        strongAuth: Boolean(grant.strongAt),
      });
      if (!auth.allowed) {
        await dk.markAlexaEventSent(store, row.id, workerId);
        return;
      }
      const stateKey = `${grant.grantId}:${payload.phone}:${payload.relay}`;
      if (!uncertainStates.has(stateKey) && lastReportedState.get(stateKey) === payload.lockState) {
        await dk.markAlexaEventSent(store, row.id, workerId);
        return;
      }
      const endpointId = deriveAlexaEndpointId(
        store.key,
        grant.username,
        payload.phone,
        payload.relay,
      );
      const renewed = await dk.renewAlexaEventLease(store, row.id, workerId);
      if (!renewed) return;
      sendAttempted = true;
      currentStateKey = stateKey;
      const res = await dk.sendAlexaEvent(
        store,
        config,
        grant.grantId,
        (lwaAccessToken) =>
          dk.buildAlexaChangeReportEvent({
            endpointId,
            lwaAccessToken,
            lockState: payload.lockState,
            cause: payload.cause,
            sampledAt: payload.sampledAt,
          }),
        httpOpts(),
      );
      if (res.unlinked || res.invalidGrant) {
        clearGrantState(grant.grantId);
        await dk.markAlexaEventFailed(
          store,
          row.id,
          workerId,
          res.unlinked ? 'Grant unlinked' : 'Invalid grant',
        );
        return;
      }
      if (res.ok || res.skipped) {
        const marked = await dk.markAlexaEventSent(store, row.id, workerId);
        if (res.ok && marked) {
          uncertainStates.delete(stateKey);
          lastReportedState.set(stateKey, payload.lockState);
        }
        return;
      }
      const waitMin = OUTBOX_RETRY_MINUTES[row.attempts];
      const updated =
        waitMin === undefined
          ? await dk.markAlexaEventFailed(store, row.id, workerId, 'Delivery failed')
          : await dk.markAlexaEventRetry(
              store,
              row.id,
              workerId,
              new Date(Date.now() + waitMin * 60_000),
              'Delivery failed',
            );
      if (updated) uncertainStates.add(stateKey);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const waitMin = OUTBOX_RETRY_MINUTES[row.attempts];
      const updated =
        waitMin === undefined
          ? await dk.markAlexaEventFailed(store, row.id, workerId, msg)
          : await dk.markAlexaEventRetry(
              store,
              row.id,
              workerId,
              new Date(Date.now() + waitMin * 60_000),
              msg,
            );
      if (updated && sendAttempted && currentStateKey) uncertainStates.add(currentStateKey);
    } finally {
      clearInterval(heartbeat);
    }
  }

  function drainAlexaOutbox(): Promise<void> {
    if (!hasDb || !eventsActive()) return Promise.resolve();
    if (drainingPromise) {
      drainAgain = true;
      return drainingPromise;
    }
    const work = (async () => {
      try {
        let rows: dk.AlexaEventOutboxRow[] = [];
        do {
          drainAgain = false;
          rows = await dk.claimAlexaEventOutbox(store, workerId, MAX_DELIVERY_CONCURRENCY);
          await Promise.allSettled(
            rows.map((row) => withDeliverySlot(() => processOutboxRow(row))),
          );
        } while ((rows.length > 0 || drainAgain) && eventsActive());
      } catch (err) {
        logger('gate').warn`Alexa outbox drain failed: ${(err as Error).message}`;
      } finally {
        drainingPromise = null;
      }
    })();
    drainingPromise = work;
    trackTask(work);
    return work;
  }

  async function captureAndEnqueue(phone: string, opts?: NotifyRelayStateOptions): Promise<void> {
    if (!eventsActive() || !hasDb) return;
    const holds = await dk.listRelayHolds(store, phone);
    const sampledMs = Math.max(Date.now(), lastSampledMs + 1);
    lastSampledMs = sampledMs;
    const sampledAt = new Date(sampledMs).toISOString();
    const heldRelays = new Set(holds.map((h) => h.relay));
    const optRelays = opts?.relays ?? [];

    if (opts?.recordCause) {
      for (const relay of optRelays) {
        openerCause.set(`${phone}:${relay}`, opts.recordCause);
      }
    }

    const targetRelays = new Set<number>(optRelays);
    for (const r of heldRelays) targetRelays.add(r);
    const marker = `:${phone}:`;
    for (const [key, state] of lastReportedState) {
      const idx = key.indexOf(marker);
      if (idx !== -1 && state === 'UNLOCKED') {
        const relay = Number(key.slice(idx + marker.length));
        if (Number.isInteger(relay)) targetRelays.add(relay);
      }
    }
    for (const key of uncertainStates) {
      const idx = key.indexOf(marker);
      if (idx !== -1) {
        const relay = Number(key.slice(idx + marker.length));
        if (Number.isInteger(relay)) targetRelays.add(relay);
      }
    }

    let enqueued = 0;
    for (const relay of targetRelays) {
      const cause =
        !opts?.useOpenerCause && opts?.cause && optRelays.includes(relay)
          ? opts.cause
          : (openerCause.get(`${phone}:${relay}`) ?? 'APP_INTERACTION');
      const lockState: 'LOCKED' | 'UNLOCKED' = heldRelays.has(relay) ? 'UNLOCKED' : 'LOCKED';
      enqueued += await dk.enqueueAlexaEventsForRelayChange(store, {
        phone,
        relay,
        payload: { sampledAt, lockState, cause, relay, phone },
      });
    }
    const causePrefix = `${phone}:`;
    for (const key of openerCause.keys()) {
      if (!key.startsWith(causePrefix)) continue;
      const relay = Number(key.slice(causePrefix.length));
      if (!heldRelays.has(relay)) openerCause.delete(key);
    }
    if (enqueued > 0) void drainAlexaOutbox();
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

  /** Resolves `true` once all in-flight Alexa events finish, or `false` if `timeoutMs` elapsed first. */
  async function alexaEventsIdle(timeoutMs = 5000): Promise<boolean> {
    if (!inFlight.size) return true;
    const deadline = Date.now() + timeoutMs;
    while (inFlight.size > 0) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) return false;
      const delay = Promise.withResolvers<void>();
      const timer = setTimeout(delay.resolve, remaining);
      timer.unref();
      try {
        await Promise.race([Promise.allSettled([...inFlight]), delay.promise]);
      } finally {
        clearTimeout(timer);
      }
    }
    return inFlight.size === 0;
  }

  return { notifyRelayState, sendDeferredResult, drainAlexaOutbox, alexaEventsIdle };
}
