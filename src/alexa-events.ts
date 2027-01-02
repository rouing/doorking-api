/**
 * @module src/alexa-events
 *
 * Login with Amazon (LWA) token lifecycle, encrypted `alexa_event_grants` persistence, Alexa Event
 * Gateway delivery, and Smart Home v3 payload builders. Pure `src/` module with zero `web/` imports.
 */
import crypto from 'node:crypto';
import { setTimeout as sleepDelay } from 'node:timers/promises';
import { isAlexaEnabled, isAlexaEventsConfigured, type ServerConfig } from './config.ts';
import { all, decrypt, encrypt, one, phoneDigits, run, transaction, type Store } from './db.ts';
import { httpError } from './errors.ts';
import { sanitizeMcpGrant, type SessionAuthClass } from './users.ts';

export type AlexaRegion = 'na' | 'eu' | 'fe';
export type AlexaChangeCause = 'VOICE_INTERACTION' | 'APP_INTERACTION' | 'PERIODIC_POLL';

export const ALEXA_LWA_TOKEN_URL = 'https://api.amazon.com/auth/o2/token';
export const ALEXA_EVENT_ENDPOINTS: Record<AlexaRegion, string> = {
  na: 'https://api.amazonalexa.com/v3/events',
  eu: 'https://api.eu.amazonalexa.com/v3/events',
  fe: 'https://api.fe.amazonalexa.com/v3/events',
};

const LWA_EXPIRY_SKEW_MS = 60_000;
const DEFAULT_LWA_TIMEOUT_MS = 5_000;
const DEFAULT_EVENT_TIMEOUT_MS = 2_500;
const DEFAULT_RETRY_DELAY_MS = 1_000;
const MAX_EVENT_ATTEMPTS = 3;
const DEFAULT_OUTBOX_LEASE_MS = 60_000;

export interface AlexaEventOutboxRow {
  id: number;
  grant_id: string;
  phone: string;
  relay: number;
  payload: Record<string, unknown>;
  status: 'queued' | 'sent' | 'failed';
  attempts: number;
  next_try: string;
  locked_until: string | null;
  locked_by: string | null;
  last_error: string | null;
  created_at: string;
  sent_at: string | null;
}

export interface AlexaEventGrant {
  grantId: string;
  region: AlexaRegion;
  lwaAccessToken: string;
  lwaRefreshToken: string;
  lwaExpiresAt: string;
  updatedAt: string;
}

export interface AlexaEventGrantRecipient {
  grantId: string;
  region: AlexaRegion;
  username: string;
  authClass: SessionAuthClass;
  strongAt: string | null;
  scopes: string[];
  relays: Record<string, number[]>;
}

export interface AlexaEventHttpOptions {
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  timeoutMs?: number;
  retryDelayMs?: number;
  log?: (message: string) => void;
}

export interface SendAlexaEventResult {
  ok: boolean;
  status?: number;
  skipped?: boolean;
  unlinked?: boolean;
  invalidGrant?: boolean;
}

export class LwaInvalidGrantError extends Error {
  constructor(message = 'Amazon LWA refresh grant is no longer valid.') {
    super(message);
    this.name = 'LwaInvalidGrantError';
  }
}

export function isAlexaRegion(value: unknown): value is AlexaRegion {
  return value === 'na' || value === 'eu' || value === 'fe';
}

interface AlexaEventGrantRow {
  grant_id: string;
  region: string;
  lwa_access_token_enc: string;
  lwa_refresh_token_enc: string;
  lwa_expires_at: string | Date;
  updated_at: string | Date;
}

interface AlexaEventGrantRecipientRow {
  grant_id: string;
  region: string;
  username: string;
  auth_class: string;
  strong_at: string | Date | null;
  grant_data: unknown;
}

const recipientFromRow = (row: AlexaEventGrantRecipientRow): AlexaEventGrantRecipient | null => {
  if (!isAlexaRegion(row.region)) return null;
  const grantData = sanitizeMcpGrant(row.grant_data);
  if (!grantData) return null;
  return {
    grantId: row.grant_id,
    region: row.region,
    username: row.username,
    authClass: row.auth_class === 'social_resident' ? 'social_resident' : 'full',
    strongAt: row.strong_at ? new Date(row.strong_at).toISOString() : null,
    scopes: grantData.scopes,
    relays: grantData.relays,
  };
};

const EVENT_GRANT_COLS =
  'g.grant_id, g.region, g.lwa_access_token_enc, g.lwa_refresh_token_enc, g.lwa_expires_at, ' +
  `to_char(g.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS updated_at`;

const grantFromRow = (store: Store, row: AlexaEventGrantRow): AlexaEventGrant | null => {
  if (!isAlexaRegion(row.region)) return null;
  return {
    grantId: row.grant_id,
    region: row.region,
    lwaAccessToken: decrypt(store, row.lwa_access_token_enc),
    lwaRefreshToken: decrypt(store, row.lwa_refresh_token_enc),
    lwaExpiresAt: new Date(row.lwa_expires_at).toISOString(),
    updatedAt: typeof row.updated_at === 'string' ? row.updated_at : row.updated_at.toISOString(),
  };
};

const asRecord = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;

const readJsonRecord = async (res: Response): Promise<Record<string, unknown> | null> => {
  try {
    return asRecord(await res.json());
  } catch {
    return null;
  }
};

const nonEmptyString = (value: unknown): string | null =>
  typeof value === 'string' && value.length > 0 ? value : null;

const positiveFiniteNumber = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;

/** Encrypts and upserts an Alexa Event Gateway LWA token row for `grantId`. */
export async function upsertAlexaEventGrant(
  store: Store,
  input: {
    grantId: string;
    region: AlexaRegion;
    lwaAccessToken: string;
    lwaRefreshToken: string;
    lwaExpiresAt: string;
  },
): Promise<void> {
  await run(
    store,
    `INSERT INTO alexa_event_grants
      (grant_id, region, lwa_access_token_enc, lwa_refresh_token_enc, lwa_expires_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, clock_timestamp())
     ON CONFLICT (grant_id) DO UPDATE SET
       region = excluded.region,
       lwa_access_token_enc = excluded.lwa_access_token_enc,
       lwa_refresh_token_enc = excluded.lwa_refresh_token_enc,
       lwa_expires_at = excluded.lwa_expires_at,
       updated_at = GREATEST(clock_timestamp(), alexa_event_grants.updated_at + interval '1 microsecond')`,
    [
      input.grantId,
      input.region,
      encrypt(store, input.lwaAccessToken),
      encrypt(store, input.lwaRefreshToken),
      input.lwaExpiresAt,
    ],
  );
}

/** Loads and decrypts an Event Gateway grant only when its owning OAuth grant is still unexpired. */
export async function findLiveAlexaEventGrant(
  store: Store,
  grantId: string,
): Promise<AlexaEventGrant | null> {
  const row = await one<AlexaEventGrantRow>(
    store,
    `SELECT ${EVENT_GRANT_COLS}
     FROM alexa_event_grants g
     JOIN oauth_grants og ON og.id = g.grant_id
     WHERE g.grant_id = $1 AND og.expires_at > now()`,
    [grantId],
  );
  return row ? grantFromRow(store, row) : null;
}

/** Returns `true` when `grantId` has a persisted `alexa_event_grants` row. */
export async function hasAlexaEventGrant(store: Store, grantId: string): Promise<boolean> {
  const row = await one<{ ok: number }>(
    store,
    'SELECT 1 AS ok FROM alexa_event_grants WHERE grant_id = $1',
    [grantId],
  );
  return Boolean(row);
}

/** Looks up a single active (non-expired) Event Gateway grant recipient without decrypting LWA tokens. */
export async function getAlexaEventGrantRecipient(
  store: Store,
  grantId: string,
): Promise<AlexaEventGrantRecipient | null> {
  const row = await one<AlexaEventGrantRecipientRow>(
    store,
    `SELECT g.grant_id, g.region, og.username, og.auth_class, og.strong_at, og.grant_data
     FROM alexa_event_grants g
     JOIN oauth_grants og ON og.id = g.grant_id
     WHERE g.grant_id = $1 AND og.expires_at > now()`,
    [grantId],
  );
  return row ? recipientFromRow(row) : null;
}

/**
 * Returns `true` when this outbox row is superseded by a newer row for the same `(grant_id, phone, relay)`:
 * - any newer row is already `'sent'` (a newer state was already delivered to Alexa), OR
 * - this row is a retry (`attempts > 0`) and any newer row has been enqueued since.
 * Fresh in-order transitions (`attempts === 0`) whose successor is still `'queued'` are NOT superseded.
 */
export async function hasNewerAlexaEvent(
  store: Store,
  input: { id: number; grantId: string; phone: string; relay: number; attempts?: number },
): Promise<boolean> {
  const row = await one<{ ok: number }>(
    store,
    `SELECT 1 AS ok
     FROM alexa_event_outbox
     WHERE grant_id = $1 AND phone = $2 AND relay = $3 AND id > $4
       AND (status = 'sent' OR $5::integer > 0)
     LIMIT 1`,
    [input.grantId, input.phone, input.relay, input.id, input.attempts ?? 0],
  );
  return Boolean(row);
}

/** Deletes the parent `oauth_grants` row for `grantId` (cascading child sessions and event grant). */
export async function deleteAlexaGrantById(store: Store, grantId: string): Promise<boolean> {
  return (await run(store, 'DELETE FROM oauth_grants WHERE id = $1', [grantId])) > 0;
}

/**
 * Enqueues an `alexa_event_outbox` row for every active Alexa Event Gateway grant whose `grant_data.relays`
 * includes `(phone, relay)`, filtering directly in SQL so unrelated grants are never loaded.
 */
export async function enqueueAlexaEventsForRelayChange(
  store: Store,
  input: {
    phone: string;
    relay: number;
    payload: Record<string, unknown>;
  },
): Promise<number> {
  const phoneKey = phoneDigits(input.phone);
  return transaction(store, async (tx) => {
    const gate = await one(tx, 'SELECT 1 AS x FROM managed_gates WHERE phone = $1 FOR KEY SHARE', [
      phoneKey,
    ]);
    if (!gate) return 0;
    return run(
      tx,
      `INSERT INTO alexa_event_outbox (grant_id, phone, relay, payload)
       SELECT g.grant_id, $1, $2, $3::jsonb
       FROM alexa_event_grants g
       JOIN oauth_grants og ON og.id = g.grant_id
       WHERE og.client_type = 'alexa'
         AND og.expires_at > now()
         AND COALESCE(og.grant_data->'relays'->$1, '[]'::jsonb) @> to_jsonb($2::integer)
       FOR KEY SHARE OF og SKIP LOCKED`,
      [phoneKey, input.relay, JSON.stringify(input.payload)],
    );
  });
}

/**
 * Claims up to `limit` due `alexa_event_outbox` rows using `FOR UPDATE OF o SKIP LOCKED` with a worker lease.
 * Holds at most one row per `(grant_id, phone, relay)` by skipping any row with an older due (queued and
 * `next_try <= now()`) predecessor, while still allowing newer rows to supersede predecessors in future backoff.
 */
export async function claimAlexaEventOutbox(
  store: Store,
  workerId: string,
  limit = 20,
  leaseMs = DEFAULT_OUTBOX_LEASE_MS,
): Promise<AlexaEventOutboxRow[]> {
  return all<AlexaEventOutboxRow>(
    store,
    `WITH due AS (
       SELECT o.id
       FROM alexa_event_outbox o
       WHERE o.status = 'queued'
         AND o.next_try <= now()
         AND (o.locked_until IS NULL OR o.locked_until < now())
         AND NOT EXISTS (
           SELECT 1 FROM alexa_event_outbox prev
           WHERE prev.grant_id = o.grant_id
             AND prev.phone = o.phone
             AND prev.relay = o.relay
             AND prev.id < o.id
             AND prev.status = 'queued'
             AND prev.next_try <= now()
         )
       ORDER BY o.next_try, o.id
       LIMIT $1
       FOR UPDATE OF o SKIP LOCKED
     )
     UPDATE alexa_event_outbox o
     SET locked_by = $2,
         locked_until = now() + ($3 * interval '1 millisecond')
     FROM due
     WHERE o.id = due.id
     RETURNING o.*`,
    [limit, workerId, leaseMs],
  );
}

/** Extends a worker's active lease on an `alexa_event_outbox` row. Returns `false` if the lease was lost. */
export async function renewAlexaEventLease(
  store: Store,
  id: number,
  workerId: string,
  leaseMs = DEFAULT_OUTBOX_LEASE_MS,
): Promise<boolean> {
  return (
    (await run(
      store,
      `UPDATE alexa_event_outbox
       SET locked_until = now() + ($3 * interval '1 millisecond')
       WHERE id = $1 AND status = 'queued' AND locked_by = $2`,
      [id, workerId, leaseMs],
    )) > 0
  );
}

/** Marks an `alexa_event_outbox` row sent, fencing strictly on `locked_by = workerId`. */
export async function markAlexaEventSent(
  store: Store,
  id: number,
  workerId: string,
): Promise<boolean> {
  return (
    (await run(
      store,
      `UPDATE alexa_event_outbox
       SET status = 'sent', attempts = attempts + 1, sent_at = now(),
           last_error = NULL, locked_until = NULL, locked_by = NULL
       WHERE id = $1 AND locked_by = $2`,
      [id, workerId],
    )) > 0
  );
}

/** Schedules a retry for an `alexa_event_outbox` row, fencing strictly on `locked_by = workerId`. */
export async function markAlexaEventRetry(
  store: Store,
  id: number,
  workerId: string,
  nextTry: Date | string,
  error: string,
): Promise<boolean> {
  return (
    (await run(
      store,
      `UPDATE alexa_event_outbox
       SET attempts = attempts + 1, next_try = $3, last_error = $4,
           locked_until = NULL, locked_by = NULL
       WHERE id = $1 AND locked_by = $2`,
      [
        id,
        workerId,
        nextTry instanceof Date ? nextTry.toISOString() : nextTry,
        error.slice(0, 300),
      ],
    )) > 0
  );
}

/** Marks an `alexa_event_outbox` row permanently failed, fencing strictly on `locked_by = workerId`. */
export async function markAlexaEventFailed(
  store: Store,
  id: number,
  workerId: string,
  error: string,
): Promise<boolean> {
  return (
    (await run(
      store,
      `UPDATE alexa_event_outbox
       SET status = 'failed', attempts = attempts + 1, last_error = $3,
           locked_until = NULL, locked_by = NULL
       WHERE id = $1 AND locked_by = $2`,
      [id, workerId, error.slice(0, 300)],
    )) > 0
  );
}

function requireLwaCredentials(config: Pick<ServerConfig, 'alexa'>): {
  clientId: string;
  clientSecret: string;
} {
  if (!isAlexaEventsConfigured(config)) {
    throw httpError('Alexa Event Gateway is not configured.', 503, 'ALEXA_EVENTS_NOT_CONFIGURED');
  }
  return {
    clientId: config.alexa?.lwaClientId?.trim() ?? '',
    clientSecret: config.alexa?.lwaClientSecret?.trim() ?? '',
  };
}

async function postLwaToken(
  params: Record<string, string>,
  opts: AlexaEventHttpOptions,
): Promise<Response> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_LWA_TIMEOUT_MS;
  return fetchImpl(ALEXA_LWA_TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(params).toString(),
    signal: AbortSignal.timeout(timeoutMs),
  });
}

/** Exchanges an `AcceptGrant` authorization code with Login with Amazon for access and refresh tokens. */
export async function exchangeLwaAuthorizationCode(
  config: Pick<ServerConfig, 'alexa'>,
  code: string,
  opts: AlexaEventHttpOptions = {},
): Promise<{ accessToken: string; refreshToken: string; expiresAt: string }> {
  const { clientId, clientSecret } = requireLwaCredentials(config);
  const now = opts.now ?? Date.now;

  let res: Response;
  try {
    res = await postLwaToken(
      {
        grant_type: 'authorization_code',
        code,
        client_id: clientId,
        client_secret: clientSecret,
      },
      opts,
    );
  } catch {
    throw httpError('Failed to exchange Amazon authorization grant.', 502, 'LWA_EXCHANGE_FAILED');
  }
  if (!res.ok) {
    throw httpError('Failed to exchange Amazon authorization grant.', 502, 'LWA_EXCHANGE_FAILED');
  }
  const json = await readJsonRecord(res);
  const accessToken = nonEmptyString(json?.access_token);
  const refreshToken = nonEmptyString(json?.refresh_token);
  const expiresIn = positiveFiniteNumber(json?.expires_in);
  if (!accessToken || !refreshToken || expiresIn === null) {
    throw httpError('Failed to exchange Amazon authorization grant.', 502, 'LWA_EXCHANGE_FAILED');
  }
  return {
    accessToken,
    refreshToken,
    expiresAt: new Date(now() + expiresIn * 1000).toISOString(),
  };
}

/**
 * Refreshes stored LWA tokens conditionally on `grant.updatedAt` so a late response never
 * overwrites or deletes a newer `AcceptGrant`. Returns `null` if the live grant disappeared.
 */
export async function refreshLwaToken(
  store: Store,
  config: Pick<ServerConfig, 'alexa'>,
  grant: AlexaEventGrant,
  opts: AlexaEventHttpOptions = {},
): Promise<AlexaEventGrant | null> {
  const { clientId, clientSecret } = requireLwaCredentials(config);
  const now = opts.now ?? Date.now;

  let res: Response;
  try {
    res = await postLwaToken(
      {
        grant_type: 'refresh_token',
        refresh_token: grant.lwaRefreshToken,
        client_id: clientId,
        client_secret: clientSecret,
      },
      opts,
    );
  } catch {
    throw httpError('Failed to refresh Amazon access token.', 502, 'LWA_REFRESH_FAILED');
  }

  const json = await readJsonRecord(res);
  if (res.status === 400 && json?.error === 'invalid_grant') {
    const deleted = await run(
      store,
      'DELETE FROM alexa_event_grants WHERE grant_id = $1 AND updated_at = $2::timestamptz',
      [grant.grantId, grant.updatedAt],
    );
    if (deleted > 0) throw new LwaInvalidGrantError();
    return findLiveAlexaEventGrant(store, grant.grantId);
  }
  if (!res.ok) {
    const terminal = res.status >= 400 && res.status < 500 && res.status !== 429;
    throw httpError(
      'Failed to refresh Amazon access token.',
      502,
      terminal ? 'LWA_REFRESH_TERMINAL' : 'LWA_REFRESH_FAILED',
    );
  }
  const accessToken = nonEmptyString(json?.access_token);
  const expiresIn = positiveFiniteNumber(json?.expires_in);
  if (!accessToken || expiresIn === null) {
    throw httpError('Failed to refresh Amazon access token.', 502, 'LWA_REFRESH_FAILED');
  }
  const refreshToken = nonEmptyString(json?.refresh_token) ?? grant.lwaRefreshToken;
  const lwaExpiresAt = new Date(now() + expiresIn * 1000).toISOString();
  const updated = await one<AlexaEventGrantRow>(
    store,
    `UPDATE alexa_event_grants g
     SET lwa_access_token_enc = $2,
         lwa_refresh_token_enc = $3,
         lwa_expires_at = $4,
         updated_at = GREATEST(clock_timestamp(), g.updated_at + interval '1 microsecond')
     WHERE g.grant_id = $1 AND g.updated_at = $5::timestamptz
     RETURNING ${EVENT_GRANT_COLS}`,
    [
      grant.grantId,
      encrypt(store, accessToken),
      encrypt(store, refreshToken),
      lwaExpiresAt,
      grant.updatedAt,
    ],
  );
  if (updated) return grantFromRow(store, updated);
  return findLiveAlexaEventGrant(store, grant.grantId);
}

function extractGatewayErrorType(json: Record<string, unknown> | null): string | null {
  if (!json) return null;
  const payload = asRecord(json.payload);
  const code = typeof payload?.code === 'string' ? payload.code.trim() : '';
  return code.length > 0 ? code : null;
}

/**
 * Posts an event payload to the grant's regional Alexa Event Gateway, reloading the live grant
 * before every attempt and sharing the 3-attempt budget across transient event and LWA failures.
 */
export async function sendAlexaEvent(
  store: Store,
  config: Pick<ServerConfig, 'alexa'>,
  grantId: string,
  buildBody: (lwaAccessToken: string) => Record<string, unknown>,
  opts: AlexaEventHttpOptions = {},
): Promise<SendAlexaEventResult> {
  if (!isAlexaEnabled(config) || !isAlexaEventsConfigured(config)) {
    return { ok: false, skipped: true };
  }
  const fetchImpl = opts.fetchImpl ?? fetch;
  const sleep = opts.sleep ?? ((ms: number) => sleepDelay(ms));
  const now = opts.now ?? Date.now;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_EVENT_TIMEOUT_MS;
  const retryDelayMs = opts.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;

  let refreshedFor401 = false;
  let forceRefreshForVersion: string | null = null;
  let attempt = 1;

  while (attempt <= MAX_EVENT_ATTEMPTS) {
    let activeGrant = await findLiveAlexaEventGrant(store, grantId);
    if (!activeGrant) return { ok: false, unlinked: true };

    const expiresMs = Date.parse(activeGrant.lwaExpiresAt);
    const needsRefresh =
      forceRefreshForVersion === activeGrant.updatedAt ||
      !Number.isFinite(expiresMs) ||
      expiresMs <= now() + LWA_EXPIRY_SKEW_MS;
    if (needsRefresh) {
      try {
        const refreshed = await refreshLwaToken(store, config, activeGrant, opts);
        if (!refreshed) return { ok: false, unlinked: true };
        activeGrant = refreshed;
        forceRefreshForVersion = null;
      } catch (err) {
        if (err instanceof LwaInvalidGrantError) {
          return {
            ok: false,
            ...(forceRefreshForVersion !== null ? { status: 401 } : {}),
            invalidGrant: true,
          };
        }
        const isTerminal =
          err !== null &&
          typeof err === 'object' &&
          'code' in err &&
          err.code === 'LWA_REFRESH_TERMINAL';
        if (!isTerminal && attempt < MAX_EVENT_ATTEMPTS) {
          await sleep(retryDelayMs);
          attempt += 1;
          continue;
        }
        return {
          ok: false,
          ...(forceRefreshForVersion !== null ? { status: 401 } : {}),
        };
      }
    }

    let res: Response;
    try {
      res = await fetchImpl(ALEXA_EVENT_ENDPOINTS[activeGrant.region], {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${activeGrant.lwaAccessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(buildBody(activeGrant.lwaAccessToken)),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      if (attempt < MAX_EVENT_ATTEMPTS) {
        await sleep(retryDelayMs);
        attempt += 1;
        continue;
      }
      return { ok: false };
    }

    if (res.ok) return { ok: true, status: res.status };

    if (res.status === 401) {
      if (refreshedFor401) return { ok: false, status: 401 };
      refreshedFor401 = true;
      forceRefreshForVersion = activeGrant.updatedAt;
      // Retry immediately once with the refreshed token without consuming a transient attempt.
      continue;
    }

    if (res.status === 403) {
      const errorType = extractGatewayErrorType(await readJsonRecord(res));
      if (errorType === 'SKILL_DISABLED_EXCEPTION') {
        await deleteAlexaGrantById(store, activeGrant.grantId);
        return { ok: false, status: 403, unlinked: true };
      }
      if (errorType === 'SKILL_NEVER_ENABLED_EXCEPTION') {
        opts.log?.(
          `Alexa Event Gateway returned SKILL_NEVER_ENABLED_EXCEPTION for region ${activeGrant.region}.`,
        );
      }
      return { ok: false, status: 403 };
    }

    if (res.status === 429 || res.status >= 500) {
      if (attempt < MAX_EVENT_ATTEMPTS) {
        await sleep(retryDelayMs);
        attempt += 1;
        continue;
      }
      return { ok: false, status: res.status };
    }

    return { ok: false, status: res.status };
  }

  return { ok: false };
}

const lockStateProperty = (
  lockState: 'LOCKED' | 'UNLOCKED',
  sampledAt: string,
): Record<string, unknown> => ({
  namespace: 'Alexa.LockController',
  name: 'lockState',
  value: lockState,
  timeOfSample: sampledAt,
  uncertaintyInMilliseconds: 1000,
});

const connectivityProperty = (sampledAt: string): Record<string, unknown> => ({
  namespace: 'Alexa.EndpointHealth',
  name: 'connectivity',
  value: { value: 'OK' },
  timeOfSample: sampledAt,
  uncertaintyInMilliseconds: 1000,
});

/** Builds an asynchronous `Alexa.Response` event for the Alexa Event Gateway (`DeferredResponse` follow-up). */
export function buildAlexaAsyncResponseEvent({
  correlationToken,
  endpointId,
  lwaAccessToken,
  lockState,
  sampledAt,
}: {
  correlationToken: string;
  endpointId: string;
  lwaAccessToken: string;
  lockState: 'LOCKED' | 'UNLOCKED';
  sampledAt: string;
}): Record<string, unknown> {
  return {
    event: {
      header: {
        namespace: 'Alexa',
        name: 'Response',
        messageId: crypto.randomUUID(),
        correlationToken,
        payloadVersion: '3',
      },
      endpoint: {
        scope: { type: 'BearerToken', token: lwaAccessToken },
        endpointId,
      },
      payload: {},
    },
    context: {
      properties: [lockStateProperty(lockState, sampledAt), connectivityProperty(sampledAt)],
    },
  };
}

/** Builds an asynchronous `Alexa.ErrorResponse` event for the Alexa Event Gateway. */
export function buildAlexaAsyncErrorEvent({
  correlationToken,
  endpointId,
  lwaAccessToken,
  errorType,
  message,
  extraPayload,
}: {
  correlationToken: string;
  endpointId: string;
  lwaAccessToken: string;
  errorType: string;
  message: string;
  extraPayload?: Record<string, unknown>;
}): Record<string, unknown> {
  return {
    event: {
      header: {
        namespace: 'Alexa',
        name: 'ErrorResponse',
        messageId: crypto.randomUUID(),
        correlationToken,
        payloadVersion: '3',
      },
      endpoint: {
        scope: { type: 'BearerToken', token: lwaAccessToken },
        endpointId,
      },
      payload: {
        ...extraPayload,
        type: errorType,
        message,
      },
    },
  };
}

/** Builds a proactive `Alexa.ChangeReport` event for lock-state transitions. */
export function buildAlexaChangeReportEvent({
  endpointId,
  lwaAccessToken,
  lockState,
  cause,
  sampledAt,
}: {
  endpointId: string;
  lwaAccessToken: string;
  lockState: 'LOCKED' | 'UNLOCKED';
  cause: AlexaChangeCause;
  sampledAt: string;
}): Record<string, unknown> {
  return {
    event: {
      header: {
        namespace: 'Alexa',
        name: 'ChangeReport',
        messageId: crypto.randomUUID(),
        payloadVersion: '3',
      },
      endpoint: {
        scope: { type: 'BearerToken', token: lwaAccessToken },
        endpointId,
      },
      payload: {
        change: {
          cause: { type: cause },
          properties: [lockStateProperty(lockState, sampledAt)],
        },
      },
    },
    context: {
      properties: [connectivityProperty(sampledAt)],
    },
  };
}

/** Maps a DoorKing HTTP status and optional `UPPER_SNAKE_CASE` error code to a sanitized Alexa error payload. */
export function mapDoorKingErrorToAlexa(
  status: number,
  code?: string,
): { type: string; message: string; extraPayload?: Record<string, unknown> } {
  switch (code) {
    case 'ALEXA_DISABLED':
      return { type: 'ENDPOINT_UNREACHABLE', message: 'Alexa integration is disabled.' };
    case 'INVALID_REQUEST':
      return { type: 'INVALID_DIRECTIVE', message: 'The request could not be processed.' };
    case 'TOKEN_EXPIRED':
      return {
        type: 'EXPIRED_AUTHORIZATION_CREDENTIAL',
        message: 'Authorization token has expired.',
      };
    case 'TOKEN_INVALID':
      return {
        type: 'INVALID_AUTHORIZATION_CREDENTIAL',
        message: 'Authorization token is invalid.',
      };
    case 'STEP_UP_REQUIRED':
    case 'BUZZ_DISABLED':
    case 'RELAY_NOT_GRANTED':
    case 'ALEXA_SCOPE_REQUIRED':
      return {
        type: 'INSUFFICIENT_PERMISSIONS',
        message: 'You do not have permission to control this gate.',
      };
    case 'ENDPOINT_NOT_FOUND':
      return {
        type: 'NO_SUCH_ENDPOINT',
        message: 'The requested gate entrance was not found.',
      };
    case 'GATE_BUSY':
      return {
        type: 'ENDPOINT_BUSY',
        message: 'The gate is busy right now. Please try again.',
      };
    case 'LIVE_RELAYS_UNAVAILABLE':
      return {
        type: 'ENDPOINT_CONTROL_UNAVAILABLE',
        message: 'Live relay control is unavailable for this gate.',
        extraPayload: { reason: 'UNKNOWN' },
      };
    case 'RELAY_ACTIVE':
      return {
        type: 'NOT_SUPPORTED_IN_CURRENT_MODE',
        message: 'The gate relay is currently active.',
        extraPayload: { currentDeviceMode: 'OTHER' },
      };
    case 'RATE_LIMIT_EXCEEDED':
      return {
        type: 'RATE_LIMIT_EXCEEDED',
        message: 'Too many unlock requests. Please wait before trying again.',
      };
    case 'BRIDGE_OFFLINE':
    case 'GATE_ERROR':
    case 'UNLOCK_TIMEOUT':
    case 'UNLOCK_UNCONFIRMED':
      return {
        type: 'ENDPOINT_UNREACHABLE',
        message: 'The gate did not respond in time.',
      };
    case undefined:
    default:
      break;
  }

  switch (status) {
    case 400:
      return { type: 'INVALID_DIRECTIVE', message: 'The request could not be processed.' };
    case 401:
      return {
        type: 'INVALID_AUTHORIZATION_CREDENTIAL',
        message: 'Authorization token is invalid.',
      };
    case 403:
      return {
        type: 'INSUFFICIENT_PERMISSIONS',
        message: 'You do not have permission to control this gate.',
      };
    case 404:
      return {
        type: 'NO_SUCH_ENDPOINT',
        message: 'The requested gate entrance was not found.',
      };
    case 429:
      return {
        type: 'RATE_LIMIT_EXCEEDED',
        message: 'Too many unlock requests. Please wait before trying again.',
      };
    case 502:
    case 503:
    case 504:
      return {
        type: 'ENDPOINT_UNREACHABLE',
        message: 'The gate did not respond in time.',
      };
    default:
      return { type: 'INTERNAL_ERROR', message: 'An unexpected error occurred.' };
  }
}
