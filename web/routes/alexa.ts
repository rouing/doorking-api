/**
 * @module web/routes/alexa
 *
 * Alexa Smart Home v3 resource routes (`/api/alexa/*`): discovery, state reporting, unlock (sync/deferred),
 * strict no-op lock check, and `AcceptGrant` LWA authorization code exchange.
 */
import * as dk from '../../index.ts';
import { deriveAlexaEndpointId } from '../../src/alexa-endpoints.ts';
import { findAlexaGrant, type AlexaGrant } from '../../src/oauth-alexa.ts';
import { logger } from '../../src/logging.ts';
import { isBridgeOffline } from '../jobs/transfers-core.ts';
import type { Modules } from '../modules.ts';
import { route, type Route } from '../routing.ts';

const ENDPOINT_ID_RE = /^dk_[0-9a-f]{24}$/;
const DIRECTIVE_DEDUPE_TTL_MS = 10 * 60_000;
const MAX_RELAY_INDEX = 18;
const DEFAULT_SYNC_CUTOFF_MS = 4500;
const DEFAULT_DEFERRED_WRITE_DEADLINE_MS = 20_000;
const DEFAULT_SYNC_WRITE_DEADLINE_MS = 5000;
const DEFAULT_SYNC_REPLY_DEADLINE_MS = 6500;
const STAFF_PULSE_SECONDS = 4;

type AlexaReply = readonly [number, Record<string, unknown>];

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasExactKeys(obj: Record<string, unknown>, allowed: readonly string[]): boolean {
  const keys = Object.keys(obj);
  return keys.length === allowed.length && keys.every((k) => allowed.includes(k));
}

function nonEmptyTrimmed(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function errorCodeOf(err: unknown): string | undefined {
  if (err !== null && typeof err === 'object' && 'code' in err && typeof err.code === 'string') {
    return err.code;
  }
  return undefined;
}

const ALEXA_ERROR_REPLIES = {
  UNLOCK_TIMEOUT: [504, 'Gate did not respond in time.'],
  UNLOCK_UNCONFIRMED: [504, 'Gate response could not be confirmed after dispatch.'],
  LIVE_RELAYS_UNAVAILABLE: [409, 'Live relay control is unavailable for this gate.'],
  GATE_BUSY: [409, 'Gate is currently busy.'],
  RATE_LIMIT_EXCEEDED: [429, 'Too many requests. Please wait before trying again.'],
  BRIDGE_OFFLINE: [503, 'Gate bridge is offline.'],
  STEP_UP_REQUIRED: [403, 'Passkey confirmation is required to open this gate.'],
  BUZZ_DISABLED: [403, 'Remote gate opening is not enabled for this community.'],
  RELAY_NOT_GRANTED: [403, 'This entrance was not granted to Alexa.'],
} as const satisfies Record<string, readonly [number, string]>;

type AlexaErrorCode = keyof typeof ALEXA_ERROR_REPLIES;

const isAlexaErrorCode = (code: string): code is AlexaErrorCode =>
  Object.hasOwn(ALEXA_ERROR_REPLIES, code);

const knownReply = (code: AlexaErrorCode): AlexaReply => {
  const [status, error] = ALEXA_ERROR_REPLIES[code];
  return [status, { error, code }];
};

const replyForCode = (code: string): AlexaReply | null =>
  isAlexaErrorCode(code) ? knownReply(code) : null;

const buildCompletedReply = (
  endpointId: string,
  alreadyOpen: boolean,
  sampledAt: string,
): AlexaReply => [
  200,
  {
    status: 'completed',
    endpointId,
    lockState: 'UNLOCKED',
    alreadyOpen,
    sampledAt,
  },
];

const timeoutReply = (dispatched: boolean): AlexaReply =>
  knownReply(dispatched ? 'UNLOCK_UNCONFIRMED' : 'UNLOCK_TIMEOUT');

function alexaUnlockFailure(err: unknown): AlexaReply {
  // Inspect explicit UPPER_SNAKE_CASE codes before gateCallFailure() collapses 504 into 502.
  const code = errorCodeOf(err);
  if (code) {
    const mapped = replyForCode(code);
    if (mapped) return mapped;
  }
  const { status } = dk.gateCallFailure(err);
  if (status === 409) return knownReply('GATE_BUSY');
  if (status === 503) return knownReply('BRIDGE_OFFLINE');
  return [502, { error: 'Gate communication error.', code: 'GATE_ERROR' }];
}

function authRefusalReply(auth: { status: number; code: string; error: string }): AlexaReply {
  return (
    replyForCode(auth.code) ?? [404, { error: 'Endpoint not found.', code: 'ENDPOINT_NOT_FOUND' }]
  );
}

export function alexaRoutes(modules: Modules): Route[] {
  const {
    alexaAuthorizeRelay,
    alexaEligibleGatesForUser,
    alexaEventFetch,
    alexaTiming,
    asGate,
    config,
    effectiveRelayLabels,
    isAlexaEventsConfigured,
    logged,
    store,
  } = modules.context;
  const { alexaNotifier, jobs, residentOpen } = modules;
  const { emitWebhook } = modules.webhooks;

  const directiveDedupe = new Map<string, { expiresAt: number; promise: Promise<AlexaReply> }>();

  function pruneDirectiveDedupe(now: number): void {
    for (const [key, entry] of directiveDedupe) {
      if (entry.expiresAt <= now) directiveDedupe.delete(key);
    }
  }

  async function loadGrant(grantId: string | null): Promise<AlexaGrant | null> {
    if (!grantId) return null;
    return findAlexaGrant(store, grantId);
  }

  async function resolveEndpoint(
    grant: AlexaGrant,
    endpointId: string,
  ): Promise<{ phone: string; relay: number } | null> {
    if (!ENDPOINT_ID_RE.test(endpointId)) return null;
    const phones = new Set<string>();
    for (const g of await dk.userGates(store, grant.username)) {
      phones.add(dk.phoneDigits(g.phoneNumber));
    }
    for (const rawPhone of Object.keys(grant.grantData.relays)) {
      const digits = dk.phoneDigits(rawPhone);
      if (digits) phones.add(digits);
    }
    for (const phone of phones) {
      const relays = new Set<number>();
      for (let r = 0; r <= MAX_RELAY_INDEX; r++) relays.add(r);
      for (const r of grant.grantData.relays[phone] ?? []) relays.add(r);
      for (const relay of relays) {
        if (deriveAlexaEndpointId(store.key, grant.username, phone, relay) === endpointId) {
          return { phone, relay };
        }
      }
    }
    return null;
  }

  return [
    route(
      'GET',
      '/api/alexa/endpoints',
      'user',
      async ({ session }): Promise<AlexaReply> => {
        const grant = await loadGrant(session.oauthGrantId);
        if (!grant) {
          return [401, { error: 'Invalid or missing access token.', code: 'TOKEN_INVALID' }];
        }
        const proactivelyReported =
          isAlexaEventsConfigured() && (await dk.hasAlexaEventGrant(store, grant.id));
        const gates = await alexaEligibleGatesForUser(session.user, {
          authClass: grant.authClass,
          scopes: grant.grantData.scopes,
          includeDisabled: false,
          strongAuth: Boolean(grant.strongAt),
        });
        const endpoints: Record<string, unknown>[] = [];
        for (const g of gates) {
          const phone = dk.phoneDigits(g.phone);
          const consented = grant.grantData.relays[phone] ?? [];
          if (!consented.length) continue;
          const consentedSet = new Set(consented);
          const visible = g.relays.filter((r) => r.eligible && consentedSet.has(r.relay));
          if (!visible.length) continue;
          const [rec, holds] = await Promise.all([
            dk.getGate(store, phone),
            dk.listRelayHolds(store, phone),
          ]);
          if (!rec) continue;
          const heldRelays = new Set(holds.map((h) => h.relay));
          const reachable = !isBridgeOffline(modules.context, asGate(rec, g.role, session.user));
          for (const relay of visible) {
            endpoints.push({
              endpointId: deriveAlexaEndpointId(store.key, session.user, phone, relay.relay),
              friendlyName: relay.friendlyName,
              description: 'DoorKing Gate Entrance (Momentary Unlock)',
              manufacturerName: 'DoorKing',
              reachable,
              lockState: heldRelays.has(relay.relay) ? 'UNLOCKED' : 'LOCKED',
              proactivelyReported,
            });
          }
        }
        return [200, { endpoints }];
      },
      { socialAllowed: 'all' },
    ),

    route(
      'GET',
      '/api/alexa/endpoints/:endpointId/state',
      'user',
      async ({ session, params }): Promise<AlexaReply> => {
        const grant = await loadGrant(session.oauthGrantId);
        if (!grant) {
          return [401, { error: 'Invalid or missing access token.', code: 'TOKEN_INVALID' }];
        }
        const resolved = await resolveEndpoint(grant, params.endpointId);
        if (!resolved) {
          return [404, { error: 'Endpoint not found.', code: 'ENDPOINT_NOT_FOUND' }];
        }
        const auth = await alexaAuthorizeRelay(session.user, resolved.phone, resolved.relay, {
          authClass: grant.authClass,
          scopes: grant.grantData.scopes,
          consentedRelays: grant.grantData.relays,
          strongAuth: Boolean(grant.strongAt),
        });
        if (!auth.allowed) {
          return [404, { error: 'Endpoint not found.', code: 'ENDPOINT_NOT_FOUND' }];
        }
        const holds = await dk.listRelayHolds(store, resolved.phone);
        const held = holds.some((h) => h.relay === resolved.relay);
        const reachable = !isBridgeOffline(
          modules.context,
          asGate(auth.gate, auth.role, session.user),
        );
        return [
          200,
          {
            endpointId: params.endpointId,
            reachable,
            lockState: held ? 'UNLOCKED' : 'LOCKED',
            sampledAt: new Date().toISOString(),
          },
        ];
      },
      { socialAllowed: 'all' },
    ),

    route(
      'POST',
      '/api/alexa/endpoints/:endpointId/unlock',
      'user',
      async ({ session, params, req }): Promise<AlexaReply> => {
        const requestStartedAt = Date.now();
        const rawBody: unknown = req.body;
        if (
          !isPlainObject(rawBody) ||
          !hasExactKeys(rawBody, ['directiveId', 'correlationToken'])
        ) {
          return [400, { error: 'Invalid unlock request.', code: 'INVALID_REQUEST' }];
        }
        const directiveId = nonEmptyTrimmed(rawBody.directiveId);
        const correlationToken = nonEmptyTrimmed(rawBody.correlationToken);
        if (!directiveId || !correlationToken) {
          return [400, { error: 'Invalid unlock request.', code: 'INVALID_REQUEST' }];
        }

        const syncCutoffDeadline =
          requestStartedAt + (alexaTiming?.syncCutoffMs ?? DEFAULT_SYNC_CUTOFF_MS);
        const syncReplyDeadline =
          requestStartedAt + (alexaTiming?.syncReplyDeadlineMs ?? DEFAULT_SYNC_REPLY_DEADLINE_MS);

        let replySettled = false;
        let timedOut = false;
        let deferred = false;
        let dispatched = false;
        let confirmedEventGrant = false;
        let grantIdForDeferred: string | null = null;
        let dedupeKey: string | null = null;
        const dedupe = Promise.withResolvers<AlexaReply>();
        dedupe.promise.catch(() => {});

        const reply = Promise.withResolvers<AlexaReply>();
        const finishReply = (value: AlexaReply): void => {
          if (replySettled) return;
          replySettled = true;
          if (dedupeKey) dedupe.resolve(value);
          reply.resolve(value);
        };
        const deferReply = (): void => {
          if (replySettled || timedOut || !confirmedEventGrant) return;
          deferred = true;
          finishReply([
            202,
            {
              status: 'deferred',
              endpointId: params.endpointId,
              estimatedDeferralInSeconds: 15,
            },
          ]);
        };
        const sendDeferredIfNeeded = (result: AlexaReply): void => {
          if (!confirmedEventGrant || !deferred || !grantIdForDeferred) return;
          if (result[0] === 200 && typeof result[1].sampledAt === 'string') {
            alexaNotifier.sendDeferredResult({
              grantId: grantIdForDeferred,
              correlationToken,
              endpointId: params.endpointId,
              outcome: { ok: true, sampledAt: result[1].sampledAt },
            });
            return;
          }
          const code = typeof result[1].code === 'string' ? result[1].code : undefined;
          alexaNotifier.sendDeferredResult({
            grantId: grantIdForDeferred,
            correlationToken,
            endpointId: params.endpointId,
            outcome: { ok: false, status: result[0], code },
          });
        };

        const cutoffTimer = setTimeout(
          () => {
            if (confirmedEventGrant) deferReply();
          },
          Math.max(0, syncCutoffDeadline - Date.now()),
        );
        const replyTimer = setTimeout(
          () => {
            if (replySettled) return;
            timedOut = true;
            finishReply(timeoutReply(dispatched));
          },
          Math.max(0, syncReplyDeadline - Date.now()),
        );

        const clearTimers = (): void => {
          clearTimeout(cutoffTimer);
          clearTimeout(replyTimer);
        };

        const work = (async (): Promise<AlexaReply> => {
          const grant = await loadGrant(session.oauthGrantId);
          if (timedOut) return timeoutReply(dispatched);
          if (!grant) {
            return [401, { error: 'Invalid or missing access token.', code: 'TOKEN_INVALID' }];
          }

          pruneDirectiveDedupe(requestStartedAt);
          const key = `${grant.id}:${directiveId}`;
          const existing = directiveDedupe.get(key);
          if (existing) {
            return existing.promise;
          }

          dedupeKey = key;
          directiveDedupe.set(key, {
            expiresAt: requestStartedAt + DIRECTIVE_DEDUPE_TTL_MS,
            promise: dedupe.promise,
          });

          const eventGrantCheck = (
            isAlexaEventsConfigured()
              ? dk.hasAlexaEventGrant(store, grant.id)
              : Promise.resolve(false)
          ).then((has) => {
            if (has && !timedOut) {
              confirmedEventGrant = true;
              grantIdForDeferred = grant.id;
              if (Date.now() >= syncCutoffDeadline) deferReply();
            }
            return has;
          });

          const [resolved, hasEventGrant] = await Promise.all([
            resolveEndpoint(grant, params.endpointId),
            eventGrantCheck,
          ]);
          if (timedOut) return timeoutReply(dispatched);
          if (!resolved) {
            const notFound: AlexaReply = [
              404,
              { error: 'Endpoint not found.', code: 'ENDPOINT_NOT_FOUND' },
            ];
            sendDeferredIfNeeded(notFound);
            return notFound;
          }

          const auth = await alexaAuthorizeRelay(session.user, resolved.phone, resolved.relay, {
            authClass: grant.authClass,
            scopes: grant.grantData.scopes,
            consentedRelays: grant.grantData.relays,
            strongAuth: Boolean(grant.strongAt),
          });
          if (timedOut) return timeoutReply(dispatched);
          if (!auth.allowed) {
            const refusal = authRefusalReply(auth);
            sendDeferredIfNeeded(refusal);
            return refusal;
          }

          const actorGate = asGate(auth.gate, auth.role, session.user);
          const writeDeadlineMs = hasEventGrant
            ? (alexaTiming?.deferredWriteDeadlineMs ?? DEFAULT_DEFERRED_WRITE_DEADLINE_MS)
            : (alexaTiming?.syncWriteDeadlineMs ?? DEFAULT_SYNC_WRITE_DEADLINE_MS);
          const notAfter = requestStartedAt + writeDeadlineMs;

          if (Date.now() >= notAfter) {
            const expired = timeoutReply(false);
            sendDeferredIfNeeded(expired);
            return expired;
          }

          const onDispatched = () => {
            dispatched = true;
          };

          try {
            let res: { alreadyOpen: boolean };
            if (auth.actuationPath === 'resident') {
              const directoryCode = auth.directoryCode;
              if (!directoryCode) {
                throw dk.httpError(
                  'You are not authorized to open this gate via Alexa.',
                  403,
                  'RELAY_NOT_GRANTED',
                );
              }
              res = await residentOpen.openGateForResident({
                gate: actorGate,
                username: session.user,
                directoryCode,
                relay: resolved.relay,
                pulseSeconds: auth.portal.pulseSeconds,
                source: 'alexa',
                prefs: auth.prefs,
                notAfter,
                onDispatched,
              });
            } else {
              const status = jobs.jobStatusFor(actorGate);
              if (!status.available) {
                if (status.busyReason === 'offline') {
                  throw dk.httpError('Gate bridge is offline.', 503, 'BRIDGE_OFFLINE');
                }
                throw dk.httpError('Gate is currently busy.', 409, 'GATE_BUSY');
              }
              const labels = await effectiveRelayLabels(actorGate, { prefs: auth.prefs });
              if (timedOut) return timeoutReply(dispatched);
              const relayName = labels[String(resolved.relay)] || `Relay ${resolved.relay}`;
              try {
                res = await jobs.pulseRelay(actorGate, resolved.relay, STAFF_PULSE_SECONDS, {
                  notAfter,
                  onDispatched,
                  cause: 'VOICE_INTERACTION',
                });
                await dk
                  .addEvent(store, actorGate.phoneNumber, {
                    user: session.user,
                    action: 'relay',
                    result: 'done',
                    summary: res.alreadyOpen
                      ? `Alexa Open (${relayName}) pulse skipped (already open)`
                      : `Alexa Open (${relayName}) pulsed (${STAFF_PULSE_SECONDS}s)`,
                  })
                  .catch(logged('gate', `Gate ${actorGate.phoneNumber}: Alexa audit write failed`));
                emitWebhook(actorGate.phoneNumber, 'relay.changed', {
                  actor: session.user,
                  source: 'alexa',
                  relay: resolved.relay,
                  pulseSeconds: STAFF_PULSE_SECONDS,
                  alreadyOpen: res.alreadyOpen,
                });
                logger('gate')
                  .info`Gate ${actorGate.phoneNumber}: Alexa Open (${relayName}) by ${session.user}`;
              } catch (err) {
                const failure = dk.gateCallFailure(err);
                await dk
                  .addEvent(store, actorGate.phoneNumber, {
                    user: session.user,
                    action: 'relay',
                    result: 'failed',
                    error: dk.scrubLinkTargets(failure.error),
                    summary: `Alexa Open (${relayName}) pulsed (${STAFF_PULSE_SECONDS}s)`,
                  })
                  .catch(logged('gate', `Gate ${actorGate.phoneNumber}: Alexa audit write failed`));
                throw err;
              }
            }
            const ok = buildCompletedReply(
              params.endpointId,
              res.alreadyOpen,
              new Date().toISOString(),
            );
            sendDeferredIfNeeded(ok);
            return ok;
          } catch (err) {
            const failure = alexaUnlockFailure(err);
            sendDeferredIfNeeded(failure);
            return failure;
          }
        })();

        work.then(
          (result) => {
            if (!replySettled) finishReply(result);
          },
          (err: unknown) => {
            if (dedupeKey && directiveDedupe.get(dedupeKey)?.promise === dedupe.promise) {
              directiveDedupe.delete(dedupeKey);
              dedupe.reject(err);
            }
            if (deferred) {
              sendDeferredIfNeeded(alexaUnlockFailure(err));
              return;
            }
            if (!replySettled) reply.reject(err);
          },
        );

        try {
          return await reply.promise;
        } finally {
          clearTimers();
        }
      },
      { socialAllowed: 'all' },
    ),

    route(
      'POST',
      '/api/alexa/endpoints/:endpointId/lock',
      'user',
      async ({ session, params, req }): Promise<AlexaReply> => {
        const grant = await loadGrant(session.oauthGrantId);
        if (!grant) {
          return [401, { error: 'Invalid or missing access token.', code: 'TOKEN_INVALID' }];
        }
        const rawBody: unknown = req.body;
        if (rawBody !== undefined && rawBody !== null) {
          if (!isPlainObject(rawBody) || Object.keys(rawBody).length > 0) {
            return [400, { error: 'Invalid lock request.', code: 'INVALID_REQUEST' }];
          }
        }
        const resolved = await resolveEndpoint(grant, params.endpointId);
        if (!resolved) {
          return [404, { error: 'Endpoint not found.', code: 'ENDPOINT_NOT_FOUND' }];
        }
        const auth = await alexaAuthorizeRelay(session.user, resolved.phone, resolved.relay, {
          authClass: grant.authClass,
          scopes: grant.grantData.scopes,
          consentedRelays: grant.grantData.relays,
          strongAuth: Boolean(grant.strongAt),
        });
        if (!auth.allowed) {
          return [404, { error: 'Endpoint not found.', code: 'ENDPOINT_NOT_FOUND' }];
        }
        const holds = await dk.listRelayHolds(store, resolved.phone);
        if (holds.some((h) => h.relay === resolved.relay)) {
          return [409, { error: 'Relay is currently active.', code: 'RELAY_ACTIVE' }];
        }
        return [
          200,
          {
            status: 'noop',
            endpointId: params.endpointId,
            lockState: 'LOCKED',
            sampledAt: new Date().toISOString(),
          },
        ];
      },
      { socialAllowed: 'all' },
    ),

    route(
      'POST',
      '/api/alexa/accept-grant',
      'user',
      async ({ session, req }): Promise<AlexaReply> => {
        const grant = await loadGrant(session.oauthGrantId);
        if (!grant) {
          return [401, { error: 'Invalid or missing access token.', code: 'TOKEN_INVALID' }];
        }
        const rawBody: unknown = req.body;
        if (!isPlainObject(rawBody) || !hasExactKeys(rawBody, ['code', 'region'])) {
          return [400, { error: 'Invalid accept-grant request.', code: 'INVALID_REQUEST' }];
        }
        const code = nonEmptyTrimmed(rawBody.code);
        const region = rawBody.region;
        if (!code || !dk.isAlexaRegion(region)) {
          return [400, { error: 'Invalid accept-grant request.', code: 'INVALID_REQUEST' }];
        }
        try {
          const tokens = await dk.exchangeLwaAuthorizationCode(config, code, {
            fetchImpl: alexaEventFetch,
            timeoutMs: alexaTiming?.eventTimeoutMs,
          });
          await dk.upsertAlexaEventGrant(store, {
            grantId: grant.id,
            region,
            lwaAccessToken: tokens.accessToken,
            lwaRefreshToken: tokens.refreshToken,
            lwaExpiresAt: tokens.expiresAt,
          });
          return [200, { ok: true }];
        } catch (err) {
          const code = errorCodeOf(err);
          logger('gate').warn`Alexa accept-grant failed (${code ?? 'UNKNOWN'})`;
          if (code === 'ALEXA_EVENTS_NOT_CONFIGURED') {
            return [
              503,
              {
                error: 'Alexa Event Gateway is not configured.',
                code: 'ALEXA_EVENTS_NOT_CONFIGURED',
              },
            ];
          }
          return [
            502,
            {
              error: 'Failed to exchange Amazon authorization grant.',
              code: 'LWA_EXCHANGE_FAILED',
            },
          ];
        }
      },
      { socialAllowed: 'all' },
    ),
  ];
}
