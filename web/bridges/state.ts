/**
 * @module web/bridges/state
 *
 * Shared bridge runtime state, rate limiters, pending device registry, and live socket lifecycle.
 */
import { RateLimiterMemory } from 'rate-limiter-flexible';
import { WebSocketServer, type WebSocket } from 'ws';
import * as dk from '../../index.ts';
import {
  BOOT_BUTTON_WINDOW_MS,
  DC8_PING_TIMEOUT_MS,
  STARTUP_GRACE_MS,
  UPGRADE_WINDOW_S,
  type BridgesDeps,
  type ConfigTrialEntry,
  type ConsoleSessionEntry,
  type PendingBridgeDevice,
  type PendingBridgeInfo,
  type PendingBridgeSnapshot,
} from './helpers.ts';

export function createBridgeState(deps: BridgesDeps) {
  const { bridgeLinks } = deps;
  const startedAt = Date.now();
  let stopping = false;

  const wss = new WebSocketServer({ noServer: true, maxPayload: 16384 });
  const allSockets = new Set<WebSocket>();
  const liveSockets = new Map<string, WebSocket>();
  const pendingDevices = new Map<string, PendingBridgeDevice>();
  const unauthByAddr = new Map<string, number>();
  let unauthTotal = 0;

  const lastConnectedAt = new Map<string, number>();
  const offlineSince = new Map<string, number>();
  const offlineAlertSent = new Set<string>();
  const lastDupHistoryAt = new Map<string, number>();
  const lastAuthFailHistoryAt = new Map<string, number>();
  const lastRadioAlertAt = new Map<string, number>();
  const configTrials = new Map<string, ConfigTrialEntry>();
  const otaTracker = new dk.BridgeOtaTracker();
  const otaTokens = new dk.BridgeOtaTokenRegistry();
  const consoleSessions = new Map<string, ConsoleSessionEntry>();

  const upgradeLimiter = new RateLimiterMemory({ points: 60, duration: UPGRADE_WINDOW_S });
  const authFailLimiter = new RateLimiterMemory({ points: 10, duration: UPGRADE_WINDOW_S });
  const claimFailLimiter = new RateLimiterMemory({ points: 5, duration: UPGRADE_WINDOW_S });
  const userRegisterLimiter = new RateLimiterMemory({ points: 5, duration: UPGRADE_WINDOW_S });
  const adminReadUserLimiter = new RateLimiterMemory({ points: 30, duration: 60 });
  const adminWriteUserLimiter = new RateLimiterMemory({ points: 10, duration: 60 });
  const adminWriteDeviceLimiter = new RateLimiterMemory({ points: 10, duration: 60 });
  const pendingConsoleAuthLimiter = new RateLimiterMemory({
    points: 3,
    duration: UPGRADE_WINDOW_S,
  });
  const pendingConsoleAuthAddrLimiter = new RateLimiterMemory({
    points: 10,
    duration: UPGRADE_WINDOW_S,
  });
  const registeredConsoleAuthLimiter = new RateLimiterMemory({
    points: 3,
    duration: UPGRADE_WINDOW_S,
  });
  const otaRequestLimiter = new RateLimiterMemory({ points: 1, duration: 10 });

  let clearConfigTrialHook: ((deviceId: string) => void) | null = null;
  const setClearConfigTrialHook = (fn: (deviceId: string) => void): void => {
    clearConfigTrialHook = fn;
  };
  const clearConfigTrial = (deviceId: string): void => {
    clearConfigTrialHook?.(deviceId);
  };

  function isInStartupGrace(): boolean {
    return Date.now() - startedAt < STARTUP_GRACE_MS;
  }

  function wasRecentlyConnected(deviceId: string): boolean {
    const ts = lastConnectedAt.get(deviceId);
    return ts !== undefined && Date.now() - ts < STARTUP_GRACE_MS;
  }

  async function isAuthRateLimited(addrKey: string): Promise<boolean> {
    const res = await authFailLimiter.get(addrKey);
    return Boolean(res && res.consumedPoints >= 10);
  }

  async function recordAuthFailure(addrKey: string): Promise<void> {
    try {
      await authFailLimiter.consume(addrKey);
    } catch {
      // limit reached; stays blocked for remainder of window
    }
  }

  async function consumeClaimAttempt(
    deviceId: string,
  ): Promise<{ allowed: boolean; isFifth: boolean }> {
    try {
      const res = await claimFailLimiter.consume(deviceId);
      return { allowed: true, isFifth: res.consumedPoints >= 5 };
    } catch {
      return { allowed: false, isFifth: true };
    }
  }

  async function resetClaimFailures(deviceId: string): Promise<void> {
    await claimFailLimiter.delete(deviceId);
  }

  async function consumeUserRegistration(username: string): Promise<boolean> {
    try {
      await userRegisterLimiter.consume(dk.userKey(username));
      return true;
    } catch {
      return false;
    }
  }

  async function consumeAdminRead(username: string): Promise<void> {
    try {
      await adminReadUserLimiter.consume(dk.userKey(username));
    } catch {
      throw dk.bridgeAdminFailure('rate_limited');
    }
  }

  async function consumeAdminWrite(username: string, deviceId: string): Promise<void> {
    try {
      await adminWriteUserLimiter.consume(dk.userKey(username));
      await adminWriteDeviceLimiter.consume(deviceId);
    } catch {
      throw dk.bridgeAdminFailure('rate_limited');
    }
  }

  function pingForDuplicate(oldWs: WebSocket): Promise<boolean> {
    if (oldWs.readyState !== oldWs.OPEN) return Promise.resolve(false);
    return new Promise((resolve) => {
      let done = false;
      const finish = (alive: boolean) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        oldWs.off('pong', onPong);
        oldWs.off('close', onClose);
        resolve(alive);
      };
      const onPong = () => finish(true);
      const onClose = () => finish(false);
      const timer = setTimeout(() => finish(false), DC8_PING_TIMEOUT_MS);
      if (typeof timer.unref === 'function') timer.unref();
      oldWs.once('pong', onPong);
      oldWs.once('close', onClose);
      try {
        oldWs.ping();
      } catch {
        finish(false);
      }
    });
  }

  function clearPendingTimers(entry: PendingBridgeDevice): void {
    clearInterval(entry.pingTimer);
    clearTimeout(entry.inactivityTimer);
    if (entry.expiryTimer !== undefined) {
      clearTimeout(entry.expiryTimer);
      entry.expiryTimer = undefined;
    }
  }

  function removePending(deviceId: string, ws?: WebSocket): void {
    const entry = pendingDevices.get(deviceId);
    if (!entry) return;
    if (ws && entry.ws !== ws) return;
    clearPendingTimers(entry);
    entry.claimCodeHash = null;
    pendingDevices.delete(deviceId);
    void dk
      .run(
        deps.store,
        `UPDATE bridge_console_auth SET status = 'expired' WHERE device_id = $1 AND status = 'pending'`,
        [deviceId],
      )
      .catch(deps.logged('bridge', 'Expire pending console auth failed'));
  }

  function evictOldestPending(addrKey?: string): boolean {
    const now = Date.now();
    let oldest: PendingBridgeDevice | null = null;
    for (const entry of pendingDevices.values()) {
      if (addrKey && entry.addrKey !== addrKey) continue;
      const hasLiveButton =
        entry.lastButtonAt !== null && now - entry.lastButtonAt <= BOOT_BUTTON_WINDOW_MS;
      if (entry.hasActiveConsoleAuth || hasLiveButton) continue;
      if (!oldest || entry.authAt < oldest.authAt) {
        oldest = entry;
      }
    }
    if (!oldest) return false;
    removePending(oldest.deviceId, oldest.ws);
    try {
      oldest.ws.close(dk.BRIDGE_CLOSE_CODES.PENDING_EXPIRED);
    } catch {
      oldest.ws.terminate();
    }
    return true;
  }

  function schedulePendingExpiry(entry: PendingBridgeDevice): void {
    clearTimeout(entry.expiryTimer);
    const delay = Math.max(0, entry.expiresAt - Date.now());
    entry.expiryTimer = setTimeout(() => {
      if (pendingDevices.get(entry.deviceId) !== entry) return;
      removePending(entry.deviceId, entry.ws);
      try {
        entry.ws.close(dk.BRIDGE_CLOSE_CODES.PENDING_EXPIRED);
      } catch {
        entry.ws.terminate();
      }
    }, delay);
    if (typeof entry.expiryTimer.unref === 'function') entry.expiryTimer.unref();
  }

  function getPending(deviceId: string): PendingBridgeSnapshot | null {
    const entry = pendingDevices.get(deviceId);
    if (!entry) return null;
    return {
      deviceId: entry.deviceId,
      spkiBase64: entry.spkiBase64,
      boardVariant: entry.boardVariant,
      keySource: entry.keySource,
      firmware: entry.firmware,
      features: [...entry.features],
      claimCodeHash: entry.claimCodeHash,
      lastButtonAt: entry.lastButtonAt,
    };
  }

  function getPendingInfo(deviceId: string): PendingBridgeInfo {
    const entry = pendingDevices.get(deviceId);
    if (!entry || entry.ws.readyState !== entry.ws.OPEN || entry.firmware === null) {
      return { ready: false };
    }
    return {
      ready: true,
      boardVariant: entry.boardVariant,
      chipRev: entry.chipRev,
      firmware: entry.firmware,
      keySource: entry.keySource,
    };
  }

  function closePending(
    deviceId: string,
    code: number = dk.BRIDGE_CLOSE_CODES.PENDING_EXPIRED,
  ): void {
    const entry = pendingDevices.get(deviceId);
    if (!entry) return;
    removePending(deviceId, entry.ws);
    try {
      entry.ws.close(code);
    } catch {
      entry.ws.terminate();
    }
  }

  function promotePendingToRegistered(deviceId: string, state: 'unassigned' | 'assigned'): boolean {
    const entry = pendingDevices.get(deviceId);
    if (!entry || entry.ws.readyState !== entry.ws.OPEN) return false;
    clearTimeout(entry.expiryTimer);
    entry.claimCodeHash = null;
    pendingDevices.delete(deviceId);

    const conn = makeConnHandle(entry.ws, new Date(entry.authAt).toISOString());
    entry.onPromoted?.(conn);
    liveSockets.set(deviceId, entry.ws);
    bridgeLinks.attach(deviceId, conn, {
      boardVariant: entry.boardVariant,
      chipRev: entry.chipRev,
      keySource: entry.keySource,
      firmware: entry.firmware,
      features: entry.features,
      linked: entry.linked,
      claimCodeHash: null,
    });
    conn.sendText({ type: 'state', state });
    return true;
  }

  function makeConnHandle(ws: WebSocket, connectedSince: string): dk.BridgeConnectionHandle {
    return {
      connectedSince,
      sendText(msg) {
        if (ws.readyState !== ws.OPEN) return false;
        try {
          ws.send(JSON.stringify(msg));
          return true;
        } catch {
          return false;
        }
      },
      sendBinary(data) {
        if (ws.readyState !== ws.OPEN) return false;
        try {
          ws.send(data, { binary: true });
          return true;
        } catch {
          return false;
        }
      },
      ping() {
        if (ws.readyState !== ws.OPEN) return false;
        try {
          ws.ping();
          return true;
        } catch {
          return false;
        }
      },
      close(code, reason) {
        try {
          ws.close(code, reason);
        } catch {
          ws.terminate();
        }
      },
      terminate() {
        ws.terminate();
      },
    };
  }

  function disconnectLive(
    deviceId: string,
    code: number = dk.BRIDGE_CLOSE_CODES.NORMAL,
    reason = 'forgotten',
  ): void {
    const ws = liveSockets.get(deviceId);
    if (ws) {
      liveSockets.delete(deviceId);
      bridgeLinks.detach(deviceId);
      try {
        ws.close(code, reason);
      } catch {
        ws.terminate();
      }
    }
  }

  function revokeLive(deviceId: string): void {
    clearConfigTrial(deviceId);
    disconnectLive(deviceId, dk.BRIDGE_CLOSE_CODES.REVOKED);
  }

  function pushState(deviceId: string, state: 'pending' | 'unassigned' | 'assigned'): boolean {
    return bridgeLinks.sendControl(deviceId, { type: 'state', state });
  }

  return {
    startedAt,
    wss,
    allSockets,
    liveSockets,
    pendingDevices,
    unauthByAddr,
    getUnauthTotal: () => unauthTotal,
    incUnauthTotal: () => {
      unauthTotal++;
    },
    decUnauthTotal: () => {
      unauthTotal = Math.max(0, unauthTotal - 1);
    },
    isStopping: () => stopping,
    setStopping: (v: boolean) => {
      stopping = v;
    },
    lastConnectedAt,
    offlineSince,
    offlineAlertSent,
    lastDupHistoryAt,
    lastAuthFailHistoryAt,
    lastRadioAlertAt,
    configTrials,
    otaTracker,
    otaTokens,
    consoleSessions,
    upgradeLimiter,
    authFailLimiter,
    claimFailLimiter,
    userRegisterLimiter,
    adminReadUserLimiter,
    adminWriteUserLimiter,
    adminWriteDeviceLimiter,
    pendingConsoleAuthLimiter,
    pendingConsoleAuthAddrLimiter,
    registeredConsoleAuthLimiter,
    otaRequestLimiter,
    setClearConfigTrialHook,
    isInStartupGrace,
    wasRecentlyConnected,
    isAuthRateLimited,
    recordAuthFailure,
    consumeClaimAttempt,
    resetClaimFailures,
    consumeUserRegistration,
    consumeAdminRead,
    consumeAdminWrite,
    pingForDuplicate,
    clearPendingTimers,
    removePending,
    evictOldestPending,
    schedulePendingExpiry,
    getPending,
    getPendingInfo,
    closePending,
    promotePendingToRegistered,
    makeConnHandle,
    disconnectLive,
    revokeLive,
    pushState,
  };
}
export type BridgeState = ReturnType<typeof createBridgeState>;
