/**
 * @module src/webhooks
 *
 * Per-gate outbound webhooks with HMAC-SHA256 signatures and an encrypted PostgreSQL delivery outbox (mirrors
 * `src/email.ts`). Blocks loopback and cloud metadata URLs by default to prevent SSRF.
 */
import crypto from 'node:crypto';
import { all, decrypt, encrypt, one, phoneDigits, run, type Store } from './db.ts';
import { httpError } from './errors.ts';
import { bodyText } from './text.ts';
import { createSafeFetch, isBlockedHost } from './net-safety.ts';
import type { WebhookDelivery, WebhookEvent, WebhookInfo } from './types.ts';

export const WEBHOOK_EVENTS: readonly WebhookEvent[] = [
  'pull.completed',
  'send.completed',
  'send.failed',
  'relay.changed',
  'suspicious.reported',
];

const RETRY_MINUTES = [1, 5, 15, 60];
const DELIVERY_BATCH = 20;
const DELIVERY_TIMEOUT_MS = 10000;
const DEFAULT_WEBHOOK_LEASE_MS = 60_000;
const MAX_WEBHOOKS_PER_GATE = 10;

export interface ClaimedWebhookDeliveryRow extends DeliveryRow {
  url: string;
  secret: string;
  enabled: boolean;
}

interface WebhookRow {
  id: string;
  phone: string;
  name: string;
  url: string;
  secret: string;
  events: WebhookEvent[];
  enabled: boolean;
  created_by: string;
  created_at: string;
}

interface DeliveryRow {
  id: number;
  webhook_id: string;
  phone: string;
  event: string;
  payload: string | null;
  status: 'queued' | 'sent' | 'failed';
  attempts: number;
  last_status: number | null;
  last_error: string | null;
  created_at: string;
  sent_at: string | null;
}

const fromWebhookRow = (row: WebhookRow): WebhookInfo => ({
  id: row.id,
  name: row.name,
  url: row.url,
  events: row.events,
  enabled: row.enabled,
  createdBy: row.created_by,
  createdAt: row.created_at,
});

const fromDeliveryRow = (row: DeliveryRow): WebhookDelivery => ({
  id: Number(row.id),
  webhookId: row.webhook_id,
  event: row.event,
  status: row.status,
  attempts: row.attempts,
  lastStatus: row.last_status,
  lastError: row.last_error,
  createdAt: row.created_at,
  sentAt: row.sent_at,
});

/**
 * Validates an external HTTPS destination URL, blocking non-HTTPS schemes, embedded credentials, IPv6 zone
 * identifiers, loopback/private/link-local literal IPs, and `.local`/`.localhost` hostnames.
 */
export function checkWebhookUrl(given: unknown, allowLocal = false, label = 'Webhook URL'): string {
  const raw = bodyText(given, label).trim();
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw httpError(`${label} must be a valid https:// URL`);
  }
  if (parsed.protocol !== 'https:' && !(allowLocal && parsed.protocol === 'http:')) {
    throw httpError(`${label} must use https://`);
  }
  if (parsed.username || parsed.password) {
    throw httpError(`${label} must not include embedded credentials`);
  }
  if (parsed.hostname.includes('%')) {
    throw httpError(`${label} must not include an IPv6 zone identifier`);
  }
  if (!allowLocal && isBlockedHost(parsed.hostname)) {
    throw httpError(`${label} cannot target loopback, private network, or link-local addresses`);
  }
  return parsed.toString();
}

/**
 * Validates and normalizes webhook event names.
 *
 * @param given - Raw event list.
 * @returns Deduplicated list of valid `WebhookEvent` values.
 * @throws HTTP 400 error when empty or containing unknown event names.
 */
function checkWebhookEvents(given: unknown): WebhookEvent[] {
  if (!Array.isArray(given) || !given.length) throw httpError('Pick at least one webhook event');
  const set = new Set<WebhookEvent>();
  for (const item of given) {
    if (typeof item !== 'string' || !WEBHOOK_EVENTS.includes(item as WebhookEvent)) {
      throw httpError(`Unknown webhook event "${String(item)}"`);
    }
    set.add(item as WebhookEvent);
  }
  return [...set];
}

/**
 * Computes the `X-DoorKing-Signature` header (`sha256=<hex>`) over `${timestamp}.${body}`.
 *
 * @param secret - Shared signing secret (`whsec_...`).
 * @param timestamp - Unix timestamp string (seconds).
 * @param body - Raw JSON request body.
 * @returns Signature header value.
 */
export function signWebhookPayload(secret: string, timestamp: string, body: string): string {
  return `sha256=${crypto.createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex')}`;
}

/**
 * Creates a webhook for a gate and returns its info plus the one-time signing secret.
 *
 * @param store - Database store handle.
 * @param phone - Gate system phone number (digits or formatted).
 * @param input - Webhook creation payload (`name`, `url`, `events`, `enabled`).
 * @param by - Username creating the webhook.
 * @param [allowLocal] - Allow `http://127.0.0.1` destinations (tests only).
 * @returns Promise resolving to `{ webhook, secret }`.
 * @throws HTTP 400 error on invalid input or when the per-gate cap is reached.
 */
export async function createWebhook(
  store: Store,
  phone: string,
  input: { name?: unknown; url?: unknown; events?: unknown; enabled?: unknown },
  by: string,
  allowLocal = false,
): Promise<{ webhook: WebhookInfo; secret: string }> {
  const phoneKey = phoneDigits(phone);
  const existing = await all<{ id: string }>(store, 'SELECT id FROM webhooks WHERE phone = $1', [
    phoneKey,
  ]);
  if (existing.length >= MAX_WEBHOOKS_PER_GATE)
    throw httpError(`At most ${MAX_WEBHOOKS_PER_GATE} webhooks per gate`);
  const name = bodyText(input.name, 'name').trim();
  if (!name || name.length > 60) throw httpError('Give the webhook a name of 1-60 characters');
  const url = checkWebhookUrl(input.url, allowLocal);
  const events = checkWebhookEvents(input.events);
  const enabled = input.enabled !== false;
  const id = crypto.randomBytes(8).toString('hex');
  const secret = `whsec_${crypto.randomBytes(24).toString('base64url')}`;
  await run(
    store,
    `INSERT INTO webhooks (id, phone, name, url, secret, events, enabled, created_by, created_at)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [
      id,
      phoneKey,
      name,
      url,
      encrypt(store, secret),
      JSON.stringify(events),
      enabled,
      by,
      new Date().toISOString(),
    ],
  );
  const row = await one<WebhookRow>(store, 'SELECT * FROM webhooks WHERE id = $1', [id]);
  if (!row) throw new Error('Failed to load created webhook');
  return { webhook: fromWebhookRow(row), secret };
}

/**
 * Lists all webhooks configured for a gate (secrets never returned).
 *
 * @param store - Database store handle.
 * @param phone - Gate system phone number (digits or formatted).
 * @returns Promise resolving to `WebhookInfo[]`.
 */
export async function listWebhooks(store: Store, phone: string): Promise<WebhookInfo[]> {
  return (
    await all<WebhookRow>(
      store,
      'SELECT * FROM webhooks WHERE phone = $1 ORDER BY created_at DESC',
      [phoneDigits(phone)],
    )
  ).map(fromWebhookRow);
}

/** Updates a webhook's name, URL, events, or enabled flag. Throws 400 on bad input or 404 when unknown. */
export async function updateWebhook(
  store: Store,
  phone: string,
  id: string,
  input: { name?: unknown; url?: unknown; events?: unknown; enabled?: unknown },
  allowLocal = false,
): Promise<WebhookInfo> {
  const phoneKey = phoneDigits(phone);
  const row = await one<WebhookRow>(store, 'SELECT * FROM webhooks WHERE phone = $1 AND id = $2', [
    phoneKey,
    id,
  ]);
  if (!row) throw httpError('Webhook not found', 404);
  const name = input.name === undefined ? row.name : bodyText(input.name, 'name').trim();
  if (!name || name.length > 60) throw httpError('Give the webhook a name of 1-60 characters');
  const url = input.url === undefined ? row.url : checkWebhookUrl(input.url, allowLocal);
  const events = input.events === undefined ? row.events : checkWebhookEvents(input.events);
  const enabled = input.enabled === undefined ? row.enabled : input.enabled === true;
  await run(
    store,
    'UPDATE webhooks SET name = $3, url = $4, events = $5, enabled = $6 WHERE phone = $1 AND id = $2',
    [phoneKey, id, name, url, JSON.stringify(events), enabled],
  );
  const updated = await one<WebhookRow>(store, 'SELECT * FROM webhooks WHERE id = $1', [id]);
  if (!updated) throw new Error('Failed to load updated webhook');
  return fromWebhookRow(updated);
}

/**
 * Deletes a webhook and cascades its delivery history.
 *
 * @param store - Database store handle.
 * @param phone - Gate system phone number (digits or formatted).
 * @param id - Webhook ID.
 * @returns Promise resolving to the deleted webhook's name.
 * @throws HTTP 404 error when not found.
 */
export async function deleteWebhook(store: Store, phone: string, id: string): Promise<string> {
  const row = await one<{ name: string }>(
    store,
    'DELETE FROM webhooks WHERE phone = $1 AND id = $2 RETURNING name',
    [phoneDigits(phone), id],
  );
  if (!row) throw httpError('Webhook not found', 404);
  return row.name;
}

/**
 * Enqueues a signed webhook delivery for every enabled webhook on `phone` subscribed to `event`.
 *
 * @param store - Database store handle.
 * @param phone - Gate system phone number (digits or formatted).
 * @param event - Event type name.
 * @param data - Event payload object.
 * @returns Promise resolving to the number of deliveries enqueued.
 */
export async function queueWebhookEvent(
  store: Store,
  phone: string,
  event: WebhookEvent,
  data: Record<string, unknown>,
): Promise<number> {
  const phoneKey = phoneDigits(phone);
  const hooks = await all<WebhookRow>(
    store,
    'SELECT * FROM webhooks WHERE phone = $1 AND enabled = true',
    [phoneKey],
  );
  const matching = hooks.filter((hook) => hook.events.includes(event));
  if (!matching.length) return 0;
  const payload = JSON.stringify({
    event,
    phone: phoneKey,
    timestamp: new Date().toISOString(),
    data,
  });
  const encrypted = encrypt(store, payload);
  for (const hook of matching) {
    await run(
      store,
      `INSERT INTO webhook_deliveries (webhook_id, phone, event, payload, status, attempts, next_try, created_at)
      VALUES ($1, $2, $3, $4, 'queued', 0, now(), now())`,
      [hook.id, phoneKey, event, encrypted],
    );
  }
  return matching.length;
}

const safeWebhookFetch = createSafeFetch({
  allowLocal: false,
  followRedirects: false,
  timeoutMs: DELIVERY_TIMEOUT_MS,
  label: 'Webhook',
});

async function postSigned(
  url: string,
  secret: string,
  event: string,
  deliveryId: string,
  body: string,
  fetchFn?: typeof fetch,
): Promise<{ ok: boolean; status: number; error?: string }> {
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = signWebhookPayload(secret, timestamp, body);
  try {
    const transport = fetchFn ?? safeWebhookFetch;
    const res = await transport(url, {
      method: 'POST',
      redirect: 'error',
      headers: {
        'Content-Type': 'application/json',
        'X-DoorKing-Event': event,
        'X-DoorKing-Delivery': deliveryId,
        'X-DoorKing-Timestamp': timestamp,
        'X-DoorKing-Signature': signature,
      },
      body,
      signal: AbortSignal.timeout(DELIVERY_TIMEOUT_MS),
    });
    if (res.status >= 300 && res.status < 400) {
      return { ok: false, status: res.status, error: `Unexpected redirect (${res.status})` };
    }
    return res.ok
      ? { ok: true, status: res.status }
      : { ok: false, status: res.status, error: `HTTP ${res.status}` };
  } catch (err) {
    return { ok: false, status: 0, error: String((err as Error).message || err).slice(0, 300) };
  }
}

/** Claims up to `limit` due webhook deliveries using `FOR UPDATE SKIP LOCKED` with a worker lease. */
export async function claimWebhookDeliveries(
  store: Store,
  workerId: string,
  limit = DELIVERY_BATCH,
  leaseMs = DEFAULT_WEBHOOK_LEASE_MS,
): Promise<ClaimedWebhookDeliveryRow[]> {
  return all<ClaimedWebhookDeliveryRow>(
    store,
    `WITH due AS (
       SELECT id FROM webhook_deliveries
       WHERE status = 'queued'
         AND next_try <= now()
         AND (locked_until IS NULL OR locked_until < now())
       ORDER BY next_try, id
       LIMIT $1
       FOR UPDATE SKIP LOCKED
     )
     UPDATE webhook_deliveries d
     SET locked_by = $2,
         locked_until = now() + ($3 * interval '1 millisecond')
     FROM due, webhooks w
     WHERE d.id = due.id AND w.id = d.webhook_id
     RETURNING d.id, d.webhook_id, d.phone, d.event, d.payload, d.status, d.attempts,
               d.last_status, d.last_error, d.created_at, d.sent_at,
               w.url, w.secret, w.enabled`,
    [limit, workerId, leaseMs],
  );
}

/** Extends a worker's active lease on a queued webhook delivery row. Returns `false` if the lease was lost. */
export async function renewWebhookDeliveryLease(
  store: Store,
  id: number,
  workerId: string,
  leaseMs = DEFAULT_WEBHOOK_LEASE_MS,
): Promise<boolean> {
  return (
    (await run(
      store,
      `UPDATE webhook_deliveries
       SET locked_until = now() + ($3 * interval '1 millisecond')
       WHERE id = $1 AND status = 'queued' AND locked_by = $2`,
      [id, workerId, leaseMs],
    )) > 0
  );
}

/** Marks a webhook delivery sent, clearing its encrypted payload and lease. Fences on `workerId` when provided. */
export async function markWebhookDeliverySent(
  store: Store,
  id: number,
  status: number | null = null,
  workerId?: string,
): Promise<boolean> {
  const params: unknown[] = [id, status];
  const fence = workerId !== undefined ? ` AND locked_by = $${params.push(workerId)}` : '';
  return (
    (await run(
      store,
      `UPDATE webhook_deliveries
       SET status = 'sent', attempts = attempts + 1, sent_at = now(), payload = NULL,
           last_error = NULL, last_status = $2, locked_until = NULL, locked_by = NULL
       WHERE id = $1${fence}`,
      params,
    )) > 0
  );
}

/** Schedules a retry for a webhook delivery and clears its lease. Fences on `workerId` when provided. */
export async function markWebhookDeliveryRetry(
  store: Store,
  id: number,
  nextTry: Date | string,
  error: string,
  status: number | null = null,
  workerId?: string,
): Promise<boolean> {
  const params: unknown[] = [
    id,
    nextTry instanceof Date ? nextTry.toISOString() : nextTry,
    error.slice(0, 300),
    status,
  ];
  const fence = workerId !== undefined ? ` AND locked_by = $${params.push(workerId)}` : '';
  return (
    (await run(
      store,
      `UPDATE webhook_deliveries
       SET attempts = attempts + 1, next_try = $2, last_error = $3, last_status = $4,
           locked_until = NULL, locked_by = NULL
       WHERE id = $1${fence}`,
      params,
    )) > 0
  );
}

/** Marks a webhook delivery permanently failed, clearing payload and lease. Fences on `workerId` when provided. */
export async function markWebhookDeliveryFailed(
  store: Store,
  id: number,
  error: string,
  status: number | null = null,
  workerId?: string,
  opts?: { countAttempt?: boolean },
): Promise<boolean> {
  const params: unknown[] = [id, error.slice(0, 300), status];
  const fence = workerId !== undefined ? ` AND locked_by = $${params.push(workerId)}` : '';
  const attemptsSet = opts?.countAttempt === false ? '' : 'attempts = attempts + 1, ';
  return (
    (await run(
      store,
      `UPDATE webhook_deliveries
       SET status = 'failed', ${attemptsSet}payload = NULL, last_error = $2, last_status = $3,
           locked_until = NULL, locked_by = NULL
       WHERE id = $1${fence}`,
      params,
    )) > 0
  );
}

// Delivers due queued webhooks with fenced SKIP LOCKED claims, lease heartbeats, and retry backoff.
export async function deliverQueuedWebhooks(
  store: Store,
  { fetchFn, log = () => {} }: { fetchFn?: typeof fetch; log?: (msg: string) => void } = {},
): Promise<{ sent: number; failed: number }> {
  const workerId = crypto.randomUUID();
  const out = { sent: 0, failed: 0 };
  for (let i = 0; i < DELIVERY_BATCH; i++) {
    const [item] = await claimWebhookDeliveries(store, workerId, 1, DEFAULT_WEBHOOK_LEASE_MS);
    if (!item) break;
    if (!item.enabled || !item.payload) {
      await markWebhookDeliveryFailed(store, item.id, 'Webhook disabled', null, workerId, {
        countAttempt: false,
      }).catch(async (err: unknown) => {
        await run(
          store,
          'UPDATE webhook_deliveries SET locked_until = NULL, locked_by = NULL WHERE id = $1 AND locked_by = $2',
          [item.id, workerId],
        ).catch(() => {});
        throw err;
      });
      continue;
    }
    const heartbeat = setInterval(
      () => {
        void renewWebhookDeliveryLease(store, item.id, workerId, DEFAULT_WEBHOOK_LEASE_MS).catch(
          () => {},
        );
      },
      Math.max(1000, Math.floor(DEFAULT_WEBHOOK_LEASE_MS / 3)),
    );
    heartbeat.unref();
    let res: { ok: boolean; status: number; error?: string };
    try {
      res = await postSigned(
        item.url,
        decrypt(store, item.secret),
        item.event,
        String(item.id),
        decrypt(store, item.payload),
        fetchFn,
      );
    } catch (err) {
      res = { ok: false, status: 0, error: String((err as Error).message || err).slice(0, 300) };
    } finally {
      clearInterval(heartbeat);
    }
    let statusPersisted = false;
    try {
      if (res.ok) {
        if (await markWebhookDeliverySent(store, item.id, res.status, workerId)) out.sent++;
        statusPersisted = true;
        continue;
      }
      const msg = res.error || 'Delivery failed';
      const statusCode = res.status || null;
      const wait = RETRY_MINUTES[item.attempts];
      const updated =
        wait === undefined
          ? await markWebhookDeliveryFailed(store, item.id, msg, statusCode, workerId)
          : await markWebhookDeliveryRetry(
              store,
              item.id,
              new Date(Date.now() + wait * 60_000),
              msg,
              statusCode,
              workerId,
            );
      statusPersisted = true;
      if (updated) {
        log(
          `Webhook ${item.webhook_id} (${item.event}) failed${wait === undefined ? ', given up' : `, retrying in ${wait} min`}: ${msg}`,
        );
        out.failed++;
      }
    } finally {
      if (!statusPersisted) {
        await run(
          store,
          'UPDATE webhook_deliveries SET locked_until = NULL, locked_by = NULL WHERE id = $1 AND locked_by = $2',
          [item.id, workerId],
        ).catch(() => {});
      }
    }
  }
  return out;
}

/**
 * Lists recent webhook delivery attempts for a gate, newest first.
 *
 * @param store - Database store handle.
 * @param phone - Gate system phone number (digits or formatted).
 * @param [limit] - Maximum rows to return (default 30).
 * @returns Promise resolving to `WebhookDelivery[]`.
 */
export async function listWebhookDeliveries(
  store: Store,
  phone: string,
  limit = 30,
): Promise<WebhookDelivery[]> {
  const rows = await all<DeliveryRow>(
    store,
    'SELECT id, webhook_id, phone, event, NULL AS payload, status, attempts, last_status, last_error, created_at, sent_at FROM webhook_deliveries WHERE phone = $1 ORDER BY id DESC LIMIT $2',
    [phoneDigits(phone), limit],
  );
  return rows.map(fromDeliveryRow);
}

/**
 * Sends a synchronous signed test ping to a configured webhook.
 *
 * @param store - Database store handle.
 * @param phone - Gate system phone number (digits or formatted).
 * @param id - Webhook ID.
 * @param [fetchFn] - Optional fetch override for tests.
 * @returns Promise resolving to `{ ok, status, error? }`.
 * @throws HTTP 404 error when the webhook does not exist.
 */
export async function sendTestWebhook(
  store: Store,
  phone: string,
  id: string,
  fetchFn?: typeof fetch,
): Promise<{ ok: boolean; status: number; error?: string }> {
  const row = await one<WebhookRow>(store, 'SELECT * FROM webhooks WHERE phone = $1 AND id = $2', [
    phoneDigits(phone),
    id,
  ]);
  if (!row) throw httpError('Webhook not found', 404);
  const body = JSON.stringify({
    event: 'webhook.test',
    phone: phoneDigits(phone),
    timestamp: new Date().toISOString(),
    data: { webhookId: row.id, name: row.name },
  });
  return postSigned(
    row.url,
    decrypt(store, row.secret),
    'webhook.test',
    `test-${crypto.randomBytes(6).toString('hex')}`,
    body,
    fetchFn,
  );
}
