/**
 * @module src/push
 *
 * Web Push notifications (RFC 8291/8292 via `web-push`) for installed PWAs and browsers. Stores per-device push
 * subscriptions in `push_subscriptions` and either uses configured VAPID keys from `config.json` or auto-generates
 * and persists a VAPID keypair (private key encrypted) in `meta`.
 */
import crypto from 'node:crypto';
import https from 'node:https';
import * as webpush from 'web-push';
import { all, decrypt, encrypt, getMeta, one, run, setMeta, type Store } from './db.ts';
import { httpError } from './errors.ts';
import { bodyText } from './text.ts';
import { createPinnedLookup, resolveSafeTarget } from './net-safety.ts';
import { userKey } from './users.ts';
import { checkWebhookUrl } from './webhooks.ts';
import type { PushSubscriptionInfo } from './types.ts';

export interface VapidConfig {
  publicKey: string;
  privateKey: string;
  subject: string;
}

export interface PushPayload {
  title: string;
  body: string;
  url?: string;
  tag?: string;
}

interface DeviceRow {
  id: string;
  username: string;
  label: string;
  created_at: string;
  last_used_at: string | null;
}
type DeviceTable = 'push_subscriptions' | 'fcm_tokens';
type DeviceDelivery = { ok: true } | { ok: false; remove?: boolean; error: string };
interface PushSubRow extends DeviceRow {
  endpoint: string;
  p256dh: string;
  auth: string;
}

const MAX_DEVICES_PER_USER = 20;

export const toDeviceInfo = (row: DeviceRow): PushSubscriptionInfo => ({
  id: row.id,
  label: row.label,
  createdAt: row.created_at,
  lastUsedAt: row.last_used_at,
});

// Enforces a per-user device cap (`MAX_DEVICES_PER_USER`), keeping `keepId` and evicting the oldest excess rows.
export async function pruneUserDevices(
  store: Store,
  table: DeviceTable,
  username: string,
  keepId: string,
): Promise<void> {
  await run(
    store,
    `DELETE FROM ${table} WHERE id IN (
    SELECT id FROM ${table} WHERE username = $1 AND id <> $2
    ORDER BY created_at DESC, id DESC
    OFFSET $3
  )`,
    [userKey(username), keepId, MAX_DEVICES_PER_USER - 1],
  );
}

// Lists a user's registered push/FCM devices from `table`, newest first.
export async function listUserDevices(
  store: Store,
  table: DeviceTable,
  username: string,
): Promise<PushSubscriptionInfo[]> {
  return (
    await all<DeviceRow>(
      store,
      `SELECT id, username, label, created_at, last_used_at FROM ${table} WHERE username = $1 ORDER BY created_at DESC`,
      [userKey(username)],
    )
  ).map(toDeviceInfo);
}

// Removes one push/FCM device belonging to `username` by `id` or its unique `altCol` (`endpoint` or `token`).
export async function deleteUserDevice(
  store: Store,
  table: DeviceTable,
  altCol: 'endpoint' | 'token',
  username: string,
  idOrAlt: string,
): Promise<boolean> {
  const target = String(idOrAlt ?? '').trim();
  if (!target) return false;
  return (
    (await run(store, `DELETE FROM ${table} WHERE username = $1 AND (id = $2 OR ${altCol} = $2)`, [
      userKey(username),
      target,
    ])) > 0
  );
}

// Delivers a notification across all registered devices of `usernames` in parallel, updating `last_used_at` and pruning stale rows.
export async function deliverToUserDevices<Row extends DeviceRow>(
  store: Store,
  table: DeviceTable,
  usernames: string[],
  deliverFn: (row: Row) => Promise<DeviceDelivery>,
  log: (msg: string) => void = () => {},
  label = 'Push',
  onRemoved?: (rows: Row[]) => Promise<void>,
): Promise<{ sent: number; failed: number; removed: number }> {
  const out = { sent: 0, failed: 0, removed: 0 };
  const unique = [...new Set(usernames.map(userKey).filter(Boolean))];
  if (!unique.length) return out;
  const rows = await all<Row>(store, `SELECT * FROM ${table} WHERE username = ANY($1::text[])`, [
    unique,
  ]);
  if (!rows.length) return out;
  const settled = await Promise.allSettled(
    rows.map(async (row) => {
      try {
        return { row, result: await deliverFn(row) };
      } catch (err) {
        return { row, result: { ok: false, error: (err as Error).message } as DeviceDelivery };
      }
    }),
  );
  const sentIds: string[] = [];
  const removedRows: Row[] = [];
  for (const item of settled) {
    if (item.status !== 'fulfilled') {
      out.failed++;
      continue;
    }
    const { row, result } = item.value;
    if (result.ok) {
      sentIds.push(row.id);
      out.sent++;
      continue;
    }
    if (result.remove) {
      removedRows.push(row);
      out.removed++;
      continue;
    }
    out.failed++;
    log(`${label} to ${row.username} (${row.label}) failed: ${result.error}`);
  }
  if (sentIds.length) {
    await run(store, `UPDATE ${table} SET last_used_at = $2 WHERE id = ANY($1::text[])`, [
      sentIds,
      new Date().toISOString(),
    ]);
  }
  if (removedRows.length) {
    await run(store, `DELETE FROM ${table} WHERE id = ANY($1::text[])`, [
      removedRows.map((r) => r.id),
    ]);
    if (onRemoved) await onRemoved(removedRows);
  }
  return out;
}

/**
 * Generates a fresh VAPID P-256 keypair (base64url) for Web Push.
 *
 * @returns `{ publicKey, privateKey }` strings.
 */
export function generateVapidKeys(): { publicKey: string; privateKey: string } {
  return webpush.generateVAPIDKeys();
}

/**
 * Returns active VAPID keys: explicit keys from `config.json` when configured, else auto-generated once and stored
 * in the `meta` table (private key encrypted with `doorking.key`).
 *
 * @param store - Database store handle.
 * @param cfg - Push config section (`vapidPublicKey`, `vapidPrivateKey`, `subject`) plus fallback `appUrl`.
 * @returns Promise resolving to `VapidConfig`.
 */
export async function ensureVapidKeys(
  store: Store,
  cfg: { vapidPublicKey?: string; vapidPrivateKey?: string; subject?: string; appUrl?: string },
): Promise<VapidConfig> {
  const subject =
    (cfg.subject || '').trim() ||
    (cfg.appUrl && /^https:\/\//.test(cfg.appUrl) ? cfg.appUrl : 'mailto:admin@localhost');
  if (cfg.vapidPublicKey && cfg.vapidPrivateKey) {
    return { publicKey: cfg.vapidPublicKey, privateKey: cfg.vapidPrivateKey, subject };
  }
  const storedPub = await getMeta(store, 'vapidPublicKey');
  const storedPriv = await getMeta(store, 'vapidPrivateKey');
  if (storedPub && storedPriv) {
    return { publicKey: storedPub, privateKey: decrypt(store, storedPriv), subject };
  }
  const generated = webpush.generateVAPIDKeys();
  await setMeta(store, 'vapidPublicKey', generated.publicKey);
  await setMeta(store, 'vapidPrivateKey', encrypt(store, generated.privateKey));
  return { publicKey: generated.publicKey, privateKey: generated.privateKey, subject };
}

/**
 * Validates and saves (or updates) a browser's PushSubscription for `username`.
 *
 * @param store - Database store handle.
 * @param username - Local account username.
 * @param body - Subscription payload (`{ endpoint, keys: { p256dh, auth }, label? }`).
 * @returns Promise resolving to the saved `PushSubscriptionInfo`.
 * @throws HTTP 400 error on invalid subscription fields.
 */
export async function savePushSubscription(
  store: Store,
  username: string,
  body: { endpoint?: unknown; keys?: unknown; label?: unknown },
): Promise<PushSubscriptionInfo> {
  const endpoint = checkWebhookUrl(body.endpoint, false, 'Push subscription endpoint');
  const keys = (body.keys && typeof body.keys === 'object' ? body.keys : {}) as {
    p256dh?: unknown;
    auth?: unknown;
  };
  const p256dh = bodyText(keys.p256dh, 'p256dh').trim();
  const auth = bodyText(keys.auth, 'auth').trim();
  if (!/^[A-Za-z0-9_-]{20,200}$/.test(p256dh) || !/^[A-Za-z0-9_-]{10,100}$/.test(auth)) {
    throw httpError('Push subscription keys (p256dh, auth) are missing or invalid');
  }
  const label = bodyText(body.label, 'label').trim().slice(0, 60) || 'Browser';
  const name = userKey(username);
  const id = crypto.randomBytes(8).toString('hex');
  const now = new Date().toISOString();
  await run(
    store,
    `INSERT INTO push_subscriptions (id, username, endpoint, p256dh, auth, label, created_at)
    VALUES ($1, $2, $3, $4, $5, $6, $7)
    ON CONFLICT (endpoint) DO UPDATE SET username = excluded.username, p256dh = excluded.p256dh,
    auth = excluded.auth, label = excluded.label`,
    [id, name, endpoint, p256dh, auth, label, now],
  );
  const row = await one<PushSubRow>(store, 'SELECT * FROM push_subscriptions WHERE endpoint = $1', [
    endpoint,
  ]);
  if (!row) throw new Error('Failed to load saved push subscription');
  await pruneUserDevices(store, 'push_subscriptions', name, row.id);
  return toDeviceInfo(row);
}

/** Lists the signed-in user's registered push devices. */
export function listPushSubscriptions(
  store: Store,
  username: string,
): Promise<PushSubscriptionInfo[]> {
  return listUserDevices(store, 'push_subscriptions', username);
}

/** Removes one push subscription belonging to `username` (by subscription `id` or `endpoint`). */
export function deletePushSubscription(
  store: Store,
  username: string,
  idOrEndpoint: string,
): Promise<boolean> {
  return deleteUserDevice(store, 'push_subscriptions', 'endpoint', username, idOrEndpoint);
}

// Sends a Web Push notification to all subscribed devices of `usernames`, pruning stale `404`/`410` subscriptions.
export async function sendPushToUsers(
  store: Store,
  vapid: VapidConfig,
  usernames: string[],
  payload: PushPayload,
  {
    sendFn,
    log = () => {},
  }: {
    sendFn?: (
      sub: webpush.PushSubscription,
      data: string,
      opts: webpush.RequestOptions,
    ) => Promise<unknown>;
    log?: (msg: string) => void;
  } = {},
): Promise<{ sent: number; failed: number; removed: number }> {
  const body = JSON.stringify({
    title: payload.title,
    body: payload.body,
    url: payload.url || '/',
    tag: payload.tag || 'doorking-alert',
  });
  const options: webpush.RequestOptions = {
    vapidDetails: {
      subject: vapid.subject,
      publicKey: vapid.publicKey,
      privateKey: vapid.privateKey,
    },
    TTL: 3600,
    timeout: 10_000,
  };
  const deliver =
    sendFn ||
    (async (sub, data, opts) => {
      const { addresses } = await resolveSafeTarget(sub.endpoint, { label: 'Push' });
      const pinnedLookup = createPinnedLookup(addresses);
      const agent = new https.Agent({
        keepAlive: false,
        ...(pinnedLookup && { lookup: pinnedLookup }),
      });
      try {
        return await webpush.sendNotification(sub, data, { ...opts, agent });
      } finally {
        agent.destroy();
      }
    });
  return deliverToUserDevices<PushSubRow>(
    store,
    'push_subscriptions',
    usernames,
    async (sub) => {
      try {
        await deliver(
          { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } },
          body,
          options,
        );
        return { ok: true };
      } catch (err) {
        const statusCode = (err as { statusCode?: number }).statusCode;
        return {
          ok: false,
          remove: statusCode === 404 || statusCode === 410,
          error: (err as Error).message,
        };
      }
    },
    log,
    'Push',
  );
}
