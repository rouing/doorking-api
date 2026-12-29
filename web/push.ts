/**
 * @module web/push
 *
 * Push delivery module: Web Push (VAPID) + optional Firebase Cloud Messaging (FCM HTTP v1) for native Android devices.
 */
import * as dk from '../index.ts';
import type { ContextModule } from './context.ts';
import { logger, logMessages } from '../src/logging.ts';

export type GateSyncReason = 'job_done' | 'relay_changed' | 'buzz_done';

const SYNC_PUSH_COALESCE_MS = 2000;

/** Builds the collapsed silent `gate_sync` FCM payload with an epoch-ms string `sentAt` for delivery-lag metrics. */
export function buildGateSyncPayload(
  phone: string,
  reason: GateSyncReason,
  nowMs = Date.now(),
): dk.FcmPayload {
  return {
    silent: true,
    collapseKey: `gate-sync-${phone}`,
    priority: 'normal',
    data: { type: 'gate_sync', gatePhone: phone, reason, sentAt: String(nowMs) },
  };
}

/**
 * Creates the server's Push module (Web Push + optional FCM).
 *
 * @param deps - Shared server context.
 * @returns VAPID key loader, FCM status, gate-admin push alert sender, user notice sender, and test push helpers.
 */
export function createPush(deps: ContextModule) {
  const { APP, config, store } = deps;
  let vapidPromise: Promise<dk.VapidConfig> | null = null;
  let fcmSender: dk.FcmSender | null = null;
  if (config.push.fcmServiceAccountPath) {
    try {
      fcmSender = dk.createFcmSender(config.push.fcmServiceAccountPath);
      if (fcmSender) logger('server').info`FCM push enabled for project ${fcmSender.projectId}`;
    } catch (err) {
      logger('server').warn`FCM service account could not be loaded: ${(err as Error).message}`;
    }
  }

  /** Loads or auto-generates the server's VAPID keypair (cached for this server instance). */
  function vapid(): Promise<dk.VapidConfig> {
    if (!vapidPromise) {
      vapidPromise = dk.ensureVapidKeys(store, { ...config.push, appUrl: APP }).catch((err) => {
        vapidPromise = null;
        throw err;
      });
    }
    return vapidPromise;
  }

  /** Returns the public VAPID key (base64url) browsers pass to `pushManager.subscribe`. */
  async function publicKey(): Promise<string> {
    return (await vapid()).publicKey;
  }

  /** True when server-side FCM HTTP v1 credentials are configured and loaded. */
  function fcmEnabled(): boolean {
    return fcmSender !== null;
  }

  const inFlight = new Set<Promise<unknown>>();
  function trackPush<T>(work: Promise<T>): Promise<T> {
    inFlight.add(work);
    void work.finally(() => {
      inFlight.delete(work);
    });
    return work;
  }

  /** Fans out a push payload across Web Push (VAPID) and Android FCM for `users`. */
  function deliverPush(
    users: string[],
    payload: { title: string; body: string; url: string; tag: string },
  ): Promise<{ sent: number; failed: number; removed: number }> {
    return trackPush(
      (async () => {
        const [web, fcm] = await Promise.all([
          dk.sendPushToUsers(store, await vapid(), users, payload, { log: logMessages('server') }),
          dk.sendFcmToUsers(store, fcmSender, users, payload, { log: logMessages('server') }),
        ]);
        return {
          sent: web.sent + fcm.sent,
          failed: web.failed + fcm.failed,
          removed: web.removed + fcm.removed,
        };
      })(),
    );
  }

  /**
   * Sends a push notification (Web Push + Android FCM) to all gate admins of `phone` with push alerts enabled
   * for `category` (or any category when omitted). Returns the number of devices sent to; never throws.
   */
  async function pushGateAlert(
    phone: string,
    title: string,
    body: string,
    category?: dk.AlertCategory,
  ): Promise<number> {
    try {
      const admins = await dk.pushAlertRecipients(store, phone, category);
      if (!admins.length) return 0;
      const result = await deliverPush(admins, {
        title,
        body,
        url: '/',
        tag: `gate-${dk.phoneDigits(phone)}`,
      });
      return result.sent;
    } catch (err) {
      logger('server').warn`Push gate alert failed: ${(err as Error).message}`;
      return 0;
    }
  }

  /**
   * Sends a test push notification to all of `username`'s subscribed Web Push + FCM devices.
   */
  async function sendTestPush(
    username: string,
  ): Promise<{ sent: number; failed: number; removed: number }> {
    return deliverPush([username], {
      title: 'DoorKing Gate Manager',
      body: 'Push notifications are working on this device.',
      url: '/',
      tag: 'doorking-test',
    });
  }

  /** Sends a test push notification specifically to `username`'s registered Android FCM devices. */
  function sendTestFcm(
    username: string,
  ): Promise<{ enabled: boolean; sent: number; failed: number; removed: number }> {
    return sendFcmDataToUser(username, {
      title: 'DoorKing Gate Manager',
      body: 'Android push notifications are working on this device.',
      url: '/',
      tag: 'doorking-test',
    });
  }

  /**
   * Sends a high-priority FCM push with custom `data` fields to `username`'s registered Android devices.
   */
  async function sendFcmDataToUser(
    username: string,
    payload: dk.FcmPayload,
  ): Promise<{ enabled: boolean; sent: number; failed: number; removed: number }> {
    if (!fcmSender) return { enabled: false, sent: 0, failed: 0, removed: 0 };
    const result = await trackPush(
      dk.sendFcmToUsers(store, fcmSender, [username], payload, {
        log: logMessages('server'),
      }),
    );
    return { enabled: true, ...result };
  }

  /**
   * Sends a push notification (Web Push + Android FCM) to one user's devices (never throws).
   */
  async function pushUserNotice(
    username: string,
    title: string,
    body: string,
    tag = 'doorking-notice',
  ): Promise<void> {
    try {
      await deliverPush([username], { title, body, url: '/', tag });
    } catch (err) {
      logger('server').warn`Push user notice failed: ${(err as Error).message}`;
    }
  }

  const syncPushLast = new Map<string, number>();
  const syncPushPending = new Map<
    string,
    { timer: ReturnType<typeof setTimeout>; reason: GateSyncReason }
  >();

  function dispatchGateSyncPush(phone: string, reason: GateSyncReason): Promise<void> {
    if (!fcmSender) return Promise.resolve();
    syncPushLast.set(phone, Date.now());
    return trackPush(
      (async () => {
        try {
          const users = await dk.fcmGateRecipients(store, phone);
          if (!users.length) return;
          await dk.sendFcmToUsers(store, fcmSender, users, buildGateSyncPayload(phone, reason), {
            log: logMessages('server'),
          });
        } catch (err) {
          logger('server').warn`Gate sync FCM push failed for ${phone}: ${(err as Error).message}`;
        }
      })(),
    );
  }

  /**
   * Sends a single collapsed silent data-only FCM push (`type: 'gate_sync'`) to all users with access to `gatePhone`
   * who have Android FCM tokens. Coalesces rapid back-to-back triggers cleanly; never throws.
   */
  async function sendGateSyncPush(gatePhone: string, reason: GateSyncReason): Promise<void> {
    if (!fcmSender) return;
    const phone = dk.phoneDigits(gatePhone);
    if (!phone) return;
    const elapsed = Date.now() - (syncPushLast.get(phone) || 0);
    if (elapsed < SYNC_PUSH_COALESCE_MS) {
      const existing = syncPushPending.get(phone);
      if (existing) {
        existing.reason = reason;
        return;
      }
      const timer = setTimeout(() => {
        const entry = syncPushPending.get(phone);
        syncPushPending.delete(phone);
        if (entry) void dispatchGateSyncPush(phone, entry.reason);
      }, SYNC_PUSH_COALESCE_MS - elapsed);
      timer.unref();
      syncPushPending.set(phone, { timer, reason });
      return;
    }
    const existing = syncPushPending.get(phone);
    if (existing) {
      clearTimeout(existing.timer);
      syncPushPending.delete(phone);
    }
    await dispatchGateSyncPush(phone, reason);
  }

  async function pushIdle(): Promise<void> {
    for (const entry of syncPushPending.values()) clearTimeout(entry.timer);
    syncPushPending.clear();
    while (inFlight.size > 0) {
      await Promise.allSettled([...inFlight]);
    }
  }

  return {
    publicKey,
    fcmEnabled,
    pushGateAlert,
    pushUserNotice,
    sendTestPush,
    sendTestFcm,
    sendFcmDataToUser,
    sendGateSyncPush,
    pushIdle,
  };
}

export type PushModule = ReturnType<typeof createPush>;
