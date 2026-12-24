/**
 * @module src/fcm
 *
 * Firebase Cloud Messaging (FCM) HTTP v1 delivery for native Android devices (`com.doorking.gate`).
 * Uses pure Node `crypto` RS256 service-account JWTs -> OAuth2 access tokens (zero extra npm dependencies)
 * and persists per-device FCM registration tokens in the `fcm_tokens` table.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import { one, run, type Store } from './db.ts';
import { httpError } from './errors.ts';
import { bodyText } from './text.ts';
import { userKey } from './users.ts';
import {
  deleteUserDevice,
  deliverToUserDevices,
  listUserDevices,
  pruneUserDevices,
  toDeviceInfo,
  type PushPayload,
} from './push.ts';
import type { PushSubscriptionInfo } from './types.ts';

interface FcmTokenRow {
  id: string;
  username: string;
  token: string;
  label: string;
  created_at: string;
  last_used_at: string | null;
  session_hash?: string | null;
}

interface ServiceAccountJson {
  project_id: string;
  client_email: string;
  private_key: string;
  token_uri?: string;
}

export interface FcmPayload extends Partial<PushPayload> {
  data?: Record<string, string>;
  silent?: boolean;
  collapseKey?: string;
  priority?: 'normal' | 'high';
  ttlSeconds?: number;
}

export interface FcmSender {
  readonly projectId: string;
  send(
    token: string,
    payload: FcmPayload,
  ): Promise<{ ok: true } | { ok: false; unregistered: boolean; error: string }>;
}

const b64url = (input: string | Buffer): string =>
  Buffer.from(input).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');

/**
 * Builds the FCM HTTP v1 `message` payload. When `payload.silent` is true, omits the `notification` block and
 * sends a collapsed normal-priority data-only message suitable for background sync.
 */
export function buildFcmMessage(
  deviceToken: string,
  payload: FcmPayload,
  tag = payload.tag || 'doorking-alert',
  extraData: Record<string, string> = {},
): Record<string, unknown> {
  if (payload.silent) {
    const ttlSeconds = Math.max(0, Math.round(payload.ttlSeconds ?? 300));
    const priority = payload.priority === 'high' ? 'HIGH' : 'NORMAL';
    const data: Record<string, string> = {
      ...(payload.url ? { url: payload.url } : {}),
      ...(payload.tag ? { tag: payload.tag } : {}),
      ...extraData,
    };
    return {
      token: deviceToken,
      data,
      android: {
        priority,
        ...(payload.collapseKey ? { collapse_key: payload.collapseKey } : {}),
        ttl: `${ttlSeconds}s`,
      },
    };
  }
  const priority = payload.priority === 'normal' ? 'NORMAL' : 'HIGH';
  return {
    token: deviceToken,
    notification: {
      title: payload.title || '',
      body: payload.body || '',
    },
    data: {
      url: payload.url || '/',
      tag,
      ...extraData,
    },
    android: {
      priority,
      ...(payload.collapseKey ? { collapse_key: payload.collapseKey } : {}),
      ...(payload.ttlSeconds !== undefined
        ? { ttl: `${Math.max(0, Math.round(payload.ttlSeconds))}s` }
        : {}),
      notification: {
        channel_id: 'doorking_alerts',
        tag,
      },
    },
  };
}

/**
 * Loads a Firebase Service Account JSON file and returns a cached-token FCM HTTP v1 sender, or `null` if unconfigured.
 */
export function createFcmSender(
  serviceAccountPath: string,
  { fetchFn = fetch }: { fetchFn?: typeof fetch } = {},
): FcmSender | null {
  const trimmed = String(serviceAccountPath || '').trim();
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- configured Firebase service account path from server config/env
  if (!trimmed || !fs.existsSync(trimmed)) return null;
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- configured Firebase service account path from server config/env
  const raw = JSON.parse(fs.readFileSync(trimmed, 'utf8')) as Partial<ServiceAccountJson>;
  if (!raw.project_id || !raw.client_email || !raw.private_key) {
    throw new Error(
      `Invalid Firebase service account JSON at ${trimmed}: missing project_id, client_email, or private_key`,
    );
  }
  const projectId = raw.project_id;
  const clientEmail = raw.client_email;
  const privateKey = raw.private_key;
  const tokenUri = raw.token_uri || 'https://oauth2.googleapis.com/token';

  let cachedToken: { accessToken: string; expiresAtMs: number } | null = null;

  async function getAccessToken(): Promise<string> {
    const nowMs = Date.now();
    if (cachedToken && cachedToken.expiresAtMs - 60_000 > nowMs) {
      return cachedToken.accessToken;
    }
    const nowSec = Math.floor(nowMs / 1000);
    const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
    const claims = b64url(
      JSON.stringify({
        iss: clientEmail,
        scope: 'https://www.googleapis.com/auth/firebase.messaging',
        aud: tokenUri,
        iat: nowSec,
        exp: nowSec + 3600,
      }),
    );
    const signingInput = `${header}.${claims}`;
    const signature = crypto.createSign('RSA-SHA256').update(signingInput).end().sign(privateKey);
    const assertion = `${signingInput}.${b64url(signature)}`;
    const body = new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion,
    });
    const res = await fetchFn(tokenUri, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) {
      throw new Error(`FCM OAuth2 token exchange failed (HTTP ${res.status})`);
    }
    const json = (await res.json()) as { access_token?: string; expires_in?: number };
    if (!json.access_token) throw new Error('FCM OAuth2 response missing access_token');
    cachedToken = {
      accessToken: json.access_token,
      expiresAtMs: nowMs + Math.max(60, Number(json.expires_in) || 3600) * 1000,
    };
    return cachedToken.accessToken;
  }

  return {
    projectId,
    async send(token, payload) {
      const accessToken = await getAccessToken();
      const tag = payload.tag || 'doorking-alert';
      const url = `https://fcm.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/messages:send`;
      const extraData: Record<string, string> = {};
      if (payload.data) {
        for (const [k, v] of Object.entries(payload.data)) {
          if (v !== undefined && v !== null) extraData[k] = String(v);
        }
      }
      const message = buildFcmMessage(token, payload, tag, extraData);
      const res = await fetchFn(url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        signal: AbortSignal.timeout(10000),
        body: JSON.stringify({ message }),
      });
      if (res.ok) return { ok: true };
      const text = await res.text().catch(() => '');
      const unregistered =
        res.status === 404 ||
        /UNREGISTERED|NOT_FOUND|Requested entity was not found|not a valid FCM registration token/i.test(
          text,
        );
      return { ok: false, unregistered, error: `HTTP ${res.status}: ${text.slice(0, 200)}` };
    },
  };
}

/**
 * Validates and saves (or updates) an Android FCM registration token for `username`.
 */
export async function saveFcmToken(
  store: Store,
  username: string,
  body: { token?: unknown; label?: unknown },
  sessionHash: string | null = null,
): Promise<PushSubscriptionInfo> {
  const token = bodyText(body.token, 'token').trim();
  if (token.length < 20 || token.length > 512 || /\s/.test(token)) {
    throw httpError('FCM device token is missing or invalid');
  }
  const label = bodyText(body.label, 'label').trim().slice(0, 60) || 'Android';
  const name = userKey(username);
  const hash = sessionHash ? String(sessionHash).trim() || null : null;
  const id = crypto.randomBytes(8).toString('hex');
  const now = new Date().toISOString();
  await run(
    store,
    `INSERT INTO fcm_tokens (id, username, token, label, created_at, session_hash)
    VALUES ($1, $2, $3, $4, $5, $6)
    ON CONFLICT (token) DO UPDATE SET username = excluded.username, label = excluded.label,
      session_hash = COALESCE(excluded.session_hash, fcm_tokens.session_hash)`,
    [id, name, token, label, now, hash],
  );
  const row = await one<FcmTokenRow>(store, 'SELECT * FROM fcm_tokens WHERE token = $1', [token]);
  if (!row) throw httpError('FCM token could not be saved', 500);
  await pruneUserDevices(store, 'fcm_tokens', name, row.id);
  return toDeviceInfo(row);
}

/** Lists the signed-in user's registered Android FCM devices. */
export function listFcmTokens(store: Store, username: string): Promise<PushSubscriptionInfo[]> {
  return listUserDevices(store, 'fcm_tokens', username);
}

/**
 * Removes one FCM token belonging to `username` (by row `id` or raw `token`).
 */
export function deleteFcmToken(
  store: Store,
  username: string,
  idOrToken: string,
): Promise<boolean> {
  return deleteUserDevice(store, 'fcm_tokens', 'token', username, idOrToken);
}

/**
 * Sends an FCM notification to all registered Android devices of `usernames`, pruning unregistered tokens
 * and cascading linked native sessions so uninstalled installs also drop their hardware biometric keys.
 */
export async function sendFcmToUsers(
  store: Store,
  sender: FcmSender | null,
  usernames: string[],
  payload: FcmPayload,
  { log = () => {} }: { log?: (msg: string) => void } = {},
): Promise<{ sent: number; failed: number; removed: number }> {
  if (!sender) return { sent: 0, failed: 0, removed: 0 };
  return deliverToUserDevices<FcmTokenRow>(
    store,
    'fcm_tokens',
    usernames,
    async (row) => {
      const res = await sender.send(row.token, payload);
      return res.ok ? res : { ok: false, remove: res.unregistered, error: res.error };
    },
    log,
    'FCM push',
    async (removedRows) => {
      const hashes = [
        ...new Set(removedRows.map((r) => r.session_hash).filter((h): h is string => Boolean(h))),
      ];
      if (!hashes.length) return;
      const deleted = await run(
        store,
        `DELETE FROM sessions WHERE token_hash = ANY($1::text[]) AND client = 'native'`,
        [hashes],
      );
      if (deleted > 0) {
        log(`FCM push: removed ${deleted} native session(s) for unregistered device(s)`);
      }
    },
  );
}
