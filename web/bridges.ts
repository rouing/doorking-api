/**
 * @module web/bridges
 *
 * WebSocket upgrade handler (`SB-13`), rate limiters (`SB-14`, `SB-33`),
 * authentication & duplicate-connection resolution (`DC-4`..`DC-9`, `DC-27`),
 * pending device registry (`AD-7`), and offline alerting (`SB-15`..`SB-17`).
 */
import crypto from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import net from 'node:net';
import path from 'node:path';
import type { Duplex } from 'node:stream';
import { RateLimiterMemory } from 'rate-limiter-flexible';
import { WebSocketServer, type WebSocket } from 'ws';
import * as dk from '../index.ts';
import { normalizeHostHeader } from './auth.ts';
import type { ContextModule } from './context.ts';
import type { MailModule } from './mail.ts';
import { logger } from '../src/logging.ts';

const UPGRADE_WINDOW_S = 15 * 60;
const AUTH_DEADLINE_MS = 10_000;
const PING_INTERVAL_MS = 30_000;
const INACTIVITY_TIMEOUT_MS = 75_000;
const DC8_PING_TIMEOUT_MS = 5_000;
const PENDING_TTL_MS = 10 * 60_000;
const PENDING_MAX_TTL_MS = 30 * 60_000;
const BOOT_BUTTON_WINDOW_MS = 120_000;
const STARTUP_GRACE_MS = 60_000;
const OFFLINE_ALERT_MS = 15 * 60_000;
const SHUTDOWN_TERMINATE_MS = 2_000;
const CONFIG_TRIAL_TIMEOUT_MS = 900_000;
const CONSOLE_AUTH_TTL_MS = 300_000;

const MAX_UNAUTH_PER_ADDR = 8;
const MAX_UNAUTH_TOTAL = 256;
const MAX_PENDING_PER_ADDR = 5;
const MAX_PENDING_TOTAL = 200;
const MAX_LIVE_TOTAL = 500;
const MAX_BINARY_OUTSIDE_SESSION_PER_MIN = 65_536;
const TEXT_RATE_PER_S = 10;
const TEXT_BURST = 20;

const AUTH_HEADER_RE = /^DKS-Bridge ([0-9a-f]{16})$/;
const VALID_HOST_RE = /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?(?::\d{1,5})?$/;
const VALID_IPV6_HOST_RE = /^\[[0-9a-f:]+\](?::\d{1,5})?$/;

/** Normalizes a host header or `PUBLIC_HOST` to the bare lowercase hostname used by `DC-5`. */
export function bridgeHostOf(raw: unknown): string {
  const normalized = normalizeHostHeader(raw);
  if (!normalized) return '';
  if (normalized.startsWith('[')) {
    return VALID_IPV6_HOST_RE.test(normalized) ? normalized : '';
  }
  return VALID_HOST_RE.test(normalized) ? normalized : '';
}

/**
 * Buckets client IPs for `SB-14` bridge rate limiters:
 * IPv4 addresses as-is (including `::ffff:`-mapped IPv4); IPv6 addresses by their `/64` prefix.
 */
export function addressKeyOf(ip: string): string {
  const raw = String(ip || '').trim().toLowerCase();
  if (!raw) return 'unknown';
  if (raw.startsWith('::ffff:')) {
    const v4 = raw.slice(7);
    if (net.isIPv4(v4)) return v4;
  }
  if (net.isIPv4(raw)) return raw;
  if (!net.isIPv6(raw)) return raw;

  const zoneIdx = raw.indexOf('%');
  const clean = zoneIdx === -1 ? raw : raw.slice(0, zoneIdx);
  const parts = clean.split('::');
  let groups: string[];
  if (parts.length === 2) {
    const left = parts[0] ? parts[0].split(':') : [];
    const right = parts[1] ? parts[1].split(':') : [];
    const missing = Math.max(0, 8 - left.length - right.length);
    groups = [...left, ...Array<string>(missing).fill('0'), ...right];
  } else {
    groups = clean.split(':');
  }
  const padded = groups.slice(0, 4).map((g) => g.padStart(4, '0'));
  while (padded.length < 4) padded.push('0000');
  return `${padded.join(':')}::/64`;
}

function abortHandshake(socket: Duplex, status: number, message: string): void {
  if (socket.destroyed || !socket.writable) {
    socket.destroy();
    return;
  }
  const reason = status === 400 ? 'Bad Request'
    : status === 403 ? 'Forbidden'
      : status === 404 ? 'Not Found'
        : status === 429 ? 'Too Many Requests'
          : 'Service Unavailable';
  const body = message.slice(0, 200);
  const head = `HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Type: text/plain\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`;
  try {
    socket.end(head);
  } catch {
    // ignore socket write errors during abort
  }
  socket.destroy();
}

export interface ConfigTrialStatus {
  status: 'none' | 'pending' | 'committed' | 'reverted' | 'timed_out';
  trialId?: string;
  startedAt?: string;
  finishedAt?: string;
  error?: string;
}

interface ConfigTrialEntry {
  trialId: string;
  status: 'pending' | 'committed' | 'reverted' | 'timed_out';
  startedAt: string;
  finishedAt?: string;
  error?: string;
  user: string;
  gatePhone: string;
  fields: string[];
  connAtStart: dk.BridgeConnectionHandle | null;
  reconnected: boolean;
  checkingStatus: boolean;
  timer: ReturnType<typeof setTimeout>;
}

interface ConsoleChallengeEntry {
  code: string;
  deviceId: string;
  requestId: number;
  isPending: boolean;
  expiresAt: number;
  status: 'pending' | 'approved' | 'denied' | 'expired';
}

interface ConsoleSessionEntry {
  user: string;
  expiresAt: number;
}

export interface PendingBridgeDevice {
  deviceId: string;
  spkiBase64: string;
  addrKey: string;
  ws: WebSocket;
  authAt: number;
  expiresAt: number;
  boardVariant: dk.BridgeBoardVariant | null;
  chipRev: string | null;
  keySource: dk.BridgeKeySource | null;
  firmware: string | null;
  features: string[];
  linked: boolean;
  claimCodeHash: string | null;
  lastButtonAt: number | null;
  hasActiveConsoleAuth: boolean;
  pingTimer: ReturnType<typeof setInterval>;
  inactivityTimer: ReturnType<typeof setTimeout>;
  expiryTimer: ReturnType<typeof setTimeout>;
  onPromoted?: (handle: dk.BridgeConnectionHandle) => void;
}

export interface PendingBridgeSnapshot {
  deviceId: string;
  spkiBase64: string;
  boardVariant: dk.BridgeBoardVariant | null;
  keySource: dk.BridgeKeySource | null;
  firmware: string | null;
  features: string[];
  claimCodeHash: string | null;
  lastButtonAt: number | null;
}

export type PendingBridgeInfo =
  | { ready: false }
  | {
    ready: true;
    boardVariant: dk.BridgeBoardVariant | null;
    chipRev: string | null;
    firmware: string | null;
    keySource: dk.BridgeKeySource | null;
  };

export function createBridges(
  deps: ContextModule & Pick<MailModule, 'gateAlert'> & {
    isPublicHost?: (host: string) => boolean;
    otaFetch?: typeof fetch;
  },
) {
  const { bridgeLinks, config, gateAlert, logged, PUBLIC_HOST, store } = deps;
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
  const usedNonces = new Set<string>();
  const configTrials = new Map<string, ConfigTrialEntry>();
  const otaTracker = new dk.BridgeOtaTracker();
  const consoleChallenges = new Map<string, ConsoleChallengeEntry>();
  const consoleSessions = new Map<string, ConsoleSessionEntry>();

  const upgradeLimiter = new RateLimiterMemory({ points: 60, duration: UPGRADE_WINDOW_S });
  const authFailLimiter = new RateLimiterMemory({ points: 10, duration: UPGRADE_WINDOW_S });
  const claimFailLimiter = new RateLimiterMemory({ points: 5, duration: UPGRADE_WINDOW_S });
  const userRegisterLimiter = new RateLimiterMemory({ points: 5, duration: UPGRADE_WINDOW_S });
  const adminReadUserLimiter = new RateLimiterMemory({ points: 30, duration: 60 });
  const adminWriteUserLimiter = new RateLimiterMemory({ points: 10, duration: 60 });
  const adminWriteDeviceLimiter = new RateLimiterMemory({ points: 10, duration: 60 });
  const pendingConsoleAuthLimiter = new RateLimiterMemory({ points: 3, duration: UPGRADE_WINDOW_S });
  const pendingConsoleAuthAddrLimiter = new RateLimiterMemory({ points: 10, duration: UPGRADE_WINDOW_S });
  const registeredConsoleAuthLimiter = new RateLimiterMemory({ points: 3, duration: UPGRADE_WINDOW_S });
  const otaRequestLimiter = new RateLimiterMemory({ points: 1, duration: 10 });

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

  async function consumeClaimAttempt(deviceId: string): Promise<{ allowed: boolean; isFifth: boolean }> {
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

  async function finalizeConfigTrial(
    deviceId: string,
    outcome: 'committed' | 'reverted' | 'timed_out',
    errorText?: string,
  ): Promise<void> {
    const entry = configTrials.get(deviceId);
    if (!entry || entry.status !== 'pending') return;
    clearTimeout(entry.timer);
    entry.status = outcome;
    entry.finishedAt = new Date().toISOString();
    if (errorText) entry.error = errorText;

    const summary = outcome === 'committed'
      ? 'Bridge network change kept'
      : outcome === 'reverted'
        ? 'Bridge network change reverted after 300 s without reaching the server'
        : 'Bridge did not reconnect after a network change';

    await dk.addEvent(store, entry.gatePhone, {
      user: entry.user,
      action: 'bridge',
      summary,
    }).catch(logged('bridge', 'Config trial history failed'));

    if (outcome === 'reverted') {
      await gateAlert(
        entry.gatePhone,
        'Bridge network change reverted',
        summary,
        'gateFailures',
      ).catch(logged('bridge', 'Config trial revert alert failed'));
    }
  }

  function startConfigTrial(
    deviceId: string,
    opts: { user: string; gatePhone: string; fields: string[]; timeoutMs?: number },
  ): { trialId: string; trialSeconds: number } {
    const prev = configTrials.get(deviceId);
    if (prev) clearTimeout(prev.timer);

    const trialId = crypto.randomUUID();
    const timeoutMs = opts.timeoutMs ?? CONFIG_TRIAL_TIMEOUT_MS;
    const timer = setTimeout(() => {
      void finalizeConfigTrial(deviceId, 'timed_out', 'Bridge did not reconnect within 900 seconds.');
    }, timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();

    configTrials.set(deviceId, {
      trialId,
      status: 'pending',
      startedAt: new Date().toISOString(),
      user: opts.user,
      gatePhone: opts.gatePhone,
      fields: [...opts.fields],
      connAtStart: bridgeLinks.connectionOf(deviceId),
      reconnected: false,
      checkingStatus: false,
      timer,
    });
    return { trialId, trialSeconds: 300 };
  }

  function getConfigTrial(deviceId: string): ConfigTrialStatus {
    const entry = configTrials.get(deviceId);
    if (!entry) return { status: 'none' };
    return {
      status: entry.status,
      trialId: entry.trialId,
      startedAt: entry.startedAt,
      ...(entry.finishedAt !== undefined && { finishedAt: entry.finishedAt }),
      ...(entry.error !== undefined && { error: entry.error }),
    };
  }

  async function checkTrialAfterReconnect(deviceId: string): Promise<void> {
    const entry = configTrials.get(deviceId);
    if (!entry || entry.status !== 'pending' || entry.checkingStatus) return;
    entry.checkingStatus = true;
    try {
      const status = await bridgeLinks.adminCall(deviceId, 'status_get', {});
      const lastChange = status.config?.lastChange;
      if (lastChange === 'committed') {
        await finalizeConfigTrial(deviceId, 'committed');
      } else if (lastChange === 'reverted') {
        await finalizeConfigTrial(
          deviceId,
          'reverted',
          'Bridge network change reverted after 300 s without reaching the server',
        );
      }
    } catch {
      // Bridge may still be settling or offline; timer or next status/hello will resolve.
    } finally {
      const current = configTrials.get(deviceId);
      if (current === entry) entry.checkingStatus = false;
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
    clearTimeout(entry.expiryTimer);
  }

  function removePending(deviceId: string, ws?: WebSocket): void {
    const entry = pendingDevices.get(deviceId);
    if (!entry) return;
    if (ws && entry.ws !== ws) return;
    clearPendingTimers(entry);
    entry.claimCodeHash = null;
    pendingDevices.delete(deviceId);
    for (const [code, ch] of consoleChallenges) {
      if (ch.isPending && ch.deviceId === deviceId) {
        consoleChallenges.delete(code);
      }
    }
  }

  function evictOldestPending(addrKey?: string): boolean {
    const now = Date.now();
    let oldest: PendingBridgeDevice | null = null;
    for (const entry of pendingDevices.values()) {
      if (addrKey && entry.addrKey !== addrKey) continue;
      const hasLiveButton = entry.lastButtonAt !== null && now - entry.lastButtonAt <= BOOT_BUTTON_WINDOW_MS;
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

  function closePending(deviceId: string, code: number = dk.BRIDGE_CLOSE_CODES.PENDING_EXPIRED): void {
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

  function disconnectLive(deviceId: string, code: number = dk.BRIDGE_CLOSE_CODES.NORMAL, reason = 'forgotten'): void {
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

  function clearConfigTrial(deviceId: string): void {
    const entry = configTrials.get(deviceId);
    if (!entry) return;
    clearTimeout(entry.timer);
    configTrials.delete(deviceId);
  }

  function revokeLive(deviceId: string): void {
    clearConfigTrial(deviceId);
    disconnectLive(deviceId, dk.BRIDGE_CLOSE_CODES.REVOKED);
  }

  function pushState(deviceId: string, state: 'pending' | 'unassigned' | 'assigned'): boolean {
    return bridgeLinks.sendControl(deviceId, { type: 'state', state });
  }

  function challengeUrl(hostOverride?: string | null): string {
    const host = bridgeHostOf(hostOverride) || bridgeHostOf(PUBLIC_HOST);
    return host ? `https://${host}/approve` : '/approve';
  }

  function formatConsoleCode(code: string): string {
    return `${code.slice(0, 4)}-${code.slice(4)}`;
  }

  async function pushLocalUserSet(deviceId: string, record: dk.BreakGlassUserRecord): Promise<void> {
    if (!bridgeLinks.isOnline(deviceId)) return;
    try {
      await bridgeLinks.adminCall(deviceId, 'local_user_set', {
        username: record.username,
        saltB64: record.saltB64,
        verifierB64: record.verifierB64,
        generation: record.generation,
      });
    } catch {
      // Bridge may not support local_auth or disconnected; next hello will retry.
    }
  }

  async function syncBreakGlassOnHello(deviceId: string, localUserGen: number, features: string[]): Promise<void> {
    if (!features.includes('local_auth')) return;
    let record = await dk.ensureBreakGlassUser(store, deviceId);
    if (record.pendingReroll) {
      record = await dk.rerollBreakGlassUser(store, deviceId);
      const row = await dk.getBridgeDevice(store, deviceId).catch(() => null);
      if (row?.gate_phone) {
        await dk.addEvent(store, row.gate_phone, {
          user: 'app',
          action: 'bridge',
          summary: `Rotated break-glass local user for bridge ${dk.displayIdOf(deviceId)} (generation ${record.generation})`,
        }).catch(logged('bridge', 'Break-glass rotation history failed'));
      }
      await pushLocalUserSet(deviceId, record);
      return;
    }
    if (localUserGen !== record.generation) {
      await pushLocalUserSet(deviceId, record);
    }
  }

  function getPendingConsoleAuth(rawCode: string): (ConsoleChallengeEntry & { pending: PendingBridgeSnapshot | null }) | null {
    const code = dk.normalizeConsoleCode(rawCode);
    if (!code) return null;
    const entry = consoleChallenges.get(code);
    if (!entry || !entry.isPending) return null;
    if (entry.status === 'pending' && Date.now() >= entry.expiresAt) {
      entry.status = 'expired';
    }
    return { ...entry, pending: getPending(entry.deviceId) };
  }

  function sendToBridgeOrPending(deviceId: string, msg: Record<string, unknown>): boolean {
    if (bridgeLinks.sendControl(deviceId, msg)) return true;
    const pending = pendingDevices.get(deviceId);
    if (pending && pending.ws.readyState === pending.ws.OPEN) {
      try {
        pending.ws.send(JSON.stringify(msg));
        return true;
      } catch {
        return false;
      }
    }
    return false;
  }

  function resolveConsoleAuthChallenge(
    rawCode: string,
    opts: {
      status: 'approved' | 'denied';
      user?: string;
      gates?: Array<{ phone: string; name: string; assigned: boolean }>;
    },
  ): { sent: boolean; deviceId: string | null } {
    const code = dk.normalizeConsoleCode(rawCode);
    if (!code) return { sent: false, deviceId: null };
    const entry = consoleChallenges.get(code);
    if (!entry) return { sent: false, deviceId: null };
    entry.status = opts.status;
    if (opts.status === 'approved' && opts.user) {
      consoleSessions.set(entry.deviceId, {
        user: opts.user,
        expiresAt: Date.now() + CONSOLE_AUTH_TTL_MS,
      });
    }
    const sent = sendToBridgeOrPending(entry.deviceId, {
      type: 'console_auth_result',
      id: entry.requestId,
      status: opts.status,
      ...(opts.user !== undefined && { user: opts.user }),
      ...(opts.gates !== undefined && { gates: opts.gates }),
    });
    if (entry.isPending) {
      const pending = pendingDevices.get(entry.deviceId);
      if (pending) pending.hasActiveConsoleAuth = false;
    }
    consoleChallenges.delete(code);
    return { sent, deviceId: entry.deviceId };
  }

  async function handleConsoleAuthStart(
    deviceId: string,
    requestId: number,
    isPending: boolean,
    addrKey: string,
    connectedHost?: string,
  ): Promise<void> {
    const now = Date.now();
    for (const [k, ch] of consoleChallenges) {
      if (now >= ch.expiresAt) consoleChallenges.delete(k);
    }

    if (isPending) {
      const pending = pendingDevices.get(deviceId);
      if (!pending) return;
      for (const ch of consoleChallenges.values()) {
        if (ch.isPending && ch.deviceId === deviceId && ch.status === 'pending' && now < ch.expiresAt) {
          sendToBridgeOrPending(deviceId, { type: 'console_auth_result', id: requestId, status: 'denied' });
          return;
        }
      }
      try {
        await pendingConsoleAuthLimiter.consume(deviceId);
        await pendingConsoleAuthAddrLimiter.consume(addrKey);
      } catch {
        sendToBridgeOrPending(deviceId, { type: 'console_auth_result', id: requestId, status: 'denied' });
        return;
      }
      let code = dk.generateConsoleCode();
      while (consoleChallenges.has(code)) code = dk.generateConsoleCode();
      consoleChallenges.set(code, {
        code,
        deviceId,
        requestId,
        isPending: true,
        expiresAt: now + CONSOLE_AUTH_TTL_MS,
        status: 'pending',
      });
      pending.hasActiveConsoleAuth = true;
      pending.expiresAt = Math.min(pending.authAt + PENDING_MAX_TTL_MS, now + PENDING_TTL_MS);
      schedulePendingExpiry(pending);
      sendToBridgeOrPending(deviceId, {
        type: 'console_auth_challenge',
        id: requestId,
        code: formatConsoleCode(code),
        url: challengeUrl(connectedHost),
        expiresInS: 300,
      });
      return;
    }

    try {
      await registeredConsoleAuthLimiter.consume(deviceId);
    } catch {
      sendToBridgeOrPending(deviceId, { type: 'console_auth_result', id: requestId, status: 'denied' });
      return;
    }

    const record = await dk.createConsoleAuth(store, deviceId, 300);
    consoleChallenges.set(record.code, {
      code: record.code,
      deviceId,
      requestId,
      isPending: false,
      expiresAt: Date.parse(record.expiresAt),
      status: 'pending',
    });
    sendToBridgeOrPending(deviceId, {
      type: 'console_auth_challenge',
      id: requestId,
      code: formatConsoleCode(record.code),
      url: challengeUrl(connectedHost),
      expiresInS: 300,
    });
  }

  async function handleConsoleGateAssign(deviceId: string, requestId: number, rawGatePhone: string): Promise<void> {
    const authSession = consoleSessions.get(deviceId);
    if (!authSession || Date.now() >= authSession.expiresAt) {
      sendToBridgeOrPending(deviceId, { type: 'console_gate_assign_result', id: requestId, ok: false, error: 'not_authenticated' });
      return;
    }
    const gatePhone = dk.phoneDigits(rawGatePhone);
    const [rec, targetRole] = await Promise.all([
      dk.getGate(store, gatePhone),
      dk.accessOf(store, gatePhone, authSession.user),
    ]);
    if (!rec || targetRole !== 'admin') {
      sendToBridgeOrPending(deviceId, { type: 'console_gate_assign_result', id: requestId, ok: false, error: 'forbidden' });
      return;
    }
    try {
      dk.checkConnTypeForFamily('serial_bridge', rec.systemFamily);
    } catch {
      sendToBridgeOrPending(deviceId, { type: 'console_gate_assign_result', id: requestId, ok: false, error: 'unsupported_family' });
      return;
    }

    const outcome = await dk.transaction(store, async (tx): Promise<{ ok: true; name: string } | { ok: false; error: string }> => {
      const row = await dk.getBridgeDevice(tx, deviceId);
      if (!row || row.revoked_at !== null) {
        return { ok: false, error: 'revoked' };
      }
      const [ownerRole, txTargetRole] = await Promise.all([
        dk.accessOf(tx, row.gate_phone, authSession.user),
        dk.accessOf(tx, gatePhone, authSession.user),
      ]);
      if (ownerRole !== 'admin' || txTargetRole !== 'admin') {
        return { ok: false, error: 'forbidden' };
      }
      if (row.gate_phone !== gatePhone) {
        await dk.run(
          tx,
          'UPDATE managed_gates SET bridge_device = NULL WHERE phone = $1 AND bridge_device = $2',
          [row.gate_phone, deviceId],
        );
        await dk.run(tx, 'UPDATE bridge_devices SET gate_phone = $2 WHERE id = $1', [deviceId, gatePhone]);
      }
      await dk.updateGateLogin(tx, gatePhone, { connType: 'serial_bridge', bridgeDevice: deviceId });
      return { ok: true, name: row.name };
    });

    if (!outcome.ok) {
      sendToBridgeOrPending(deviceId, { type: 'console_gate_assign_result', id: requestId, ok: false, error: outcome.error });
      return;
    }

    pushState(deviceId, 'assigned');
    await dk.writeBridgeAudit(store, {
      deviceId,
      gatePhone,
      actor: authSession.user,
      action: 'console_gate_assigned',
      detail: { gatePhone },
    });
    await dk.addEvent(store, gatePhone, {
      user: authSession.user,
      action: 'bridge',
      summary: `Assigned bridge device "${outcome.name}" (${dk.displayIdOf(deviceId)}) via console sign-in`,
    });
    sendToBridgeOrPending(deviceId, { type: 'console_gate_assign_result', id: requestId, ok: true });
  }

  async function handleOtaRequest(deviceId: string, rawVersion: string): Promise<void> {
    try {
      await otaRequestLimiter.consume(deviceId);
    } catch {
      sendToBridgeOrPending(deviceId, { type: 'ota_request_ack', ok: false, error: 'rate_limited' });
      return;
    }

    const live = bridgeLinks.statusOf(deviceId);
    const currentOta = otaTracker.get(deviceId);
    const otaActive = Boolean(
      currentOta && (
        currentOta.state === 'starting'
        || currentOta.state === 'downloading'
        || currentOta.state === 'verifying'
        || currentOta.state === 'rebooting'
      ),
    );
    if (
      bridgeLinks.hasActiveSession(deviceId)
      || bridgeLinks.isBridgeAdminInFlight(deviceId)
      || live?.stickUpdate?.state === 'running'
      || otaActive
    ) {
      sendToBridgeOrPending(deviceId, { type: 'ota_request_ack', ok: false, error: 'busy' });
      return;
    }

    if (!live || !live.features.includes('ota')) {
      sendToBridgeOrPending(deviceId, { type: 'ota_request_ack', ok: false, error: 'unsupported' });
      return;
    }

    const row = await dk.getBridgeDevice(store, deviceId).catch(() => null);
    const boardVariant = live.boardVariant ?? row?.board_variant ?? null;
    if (!boardVariant) {
      sendToBridgeOrPending(deviceId, { type: 'ota_request_ack', ok: false, error: 'release_not_found' });
      return;
    }

    const mediaDir = deps.ROOT ?? path.resolve(import.meta.dirname, '..');
    const release = await dk.resolveBridgeOtaRelease(store, {
      boardVariant,
      version: rawVersion,
      mediaDir,
      fetchImpl: deps.otaFetch,
    });
    if (!release) {
      sendToBridgeOrPending(deviceId, { type: 'ota_request_ack', ok: false, error: 'release_not_found' });
      return;
    }

    const otaToken = dk.issueOtaToken(deviceId, release.id);
    const payload = dk.buildOtaStartPayload(release, otaToken);
    otaTracker.markStarting(deviceId, release);
    sendToBridgeOrPending(deviceId, {
      type: 'ota_request_ack',
      ok: true,
      version: release.version,
      releaseId: release.id,
    });

    try {
      await bridgeLinks.adminCall(deviceId, 'ota_start', payload as unknown as Record<string, unknown>);
    } catch (err) {
      dk.revokeOtaTokensForDevice(deviceId);
      otaTracker.reset(deviceId);
      logger('bridge').warn`Bridge ${deviceId} console ota_start failed: ${(err as Error).message}`;
      return;
    }

    await dk.writeBridgeAudit(store, {
      deviceId,
      gatePhone: row?.gate_phone ?? null,
      actor: 'bridge_console',
      action: 'ota_start',
      detail: { releaseId: release.id, version: release.version, boardVariant: release.boardVariant },
    });
  }

  async function maybeRecordDupHistory(deviceId: string, gatePhone: string | null | undefined): Promise<void> {
    if (!gatePhone) return;
    const now = Date.now();
    const prev = lastDupHistoryAt.get(deviceId);
    if (prev !== undefined && now - prev < 3600_000) return;
    lastDupHistoryAt.set(deviceId, now);
    await dk.addEvent(store, gatePhone, {
      user: 'app',
      action: 'bridge',
      summary: `Two connections used bridge device ${dk.displayIdOf(deviceId)} at once`,
    }).catch(logged('bridge', 'Duplicate connection history failed'));
  }

  async function maybeRecordAuthFailHistory(deviceId: string, gatePhone: string | null | undefined): Promise<void> {
    if (!gatePhone) return;
    const now = Date.now();
    const prev = lastAuthFailHistoryAt.get(deviceId);
    if (prev !== undefined && now - prev < 3600_000) return;
    lastAuthFailHistoryAt.set(deviceId, now);
    await dk.addEvent(store, gatePhone, {
      user: 'app',
      action: 'bridge',
      summary: `Failed bridge sign-in for ${dk.displayIdOf(deviceId)}`,
    }).catch(logged('bridge', 'Auth failure history failed'));
  }

  async function maybeSendRadioCommandModeAlert(deviceId: string): Promise<void> {
    const now = Date.now();
    const prev = lastRadioAlertAt.get(deviceId);
    if (prev !== undefined && now - prev < 24 * 3600_000) return;
    const row = await dk.getBridgeDevice(store, deviceId).catch(() => null);
    if (!row?.gate_phone) return;
    lastRadioAlertAt.set(deviceId, now);
    await dk.clearRadioSettings(store, deviceId).catch(logged('bridge', 'Clear radio settings failed'));
    await gateAlert(
      row.gate_phone,
      'Gate radio may be in command mode',
      `"${row.name}" forwarded a byte sequence that can switch its radio into command mode. Use Recover radio in System Settings → Bridge.`,
      'gateFailures',
    ).catch(logged('bridge', 'Radio command mode alert failed'));
  }

  async function checkOffline(): Promise<void> {
    if (stopping || !config.transports.bridge.enabled) return;
    const rows = await dk.all<{ phone: string; id: string; name: string; last_seen_at: string | null }>(
      store,
      `SELECT g.phone, b.id, b.name, b.last_seen_at
         FROM managed_gates g
         JOIN bridge_devices b ON b.id = g.bridge_device
        WHERE b.revoked_at IS NULL`,
      [],
    );
    const now = Date.now();
    for (const row of rows) {
      if (bridgeLinks.isOnline(row.id)) continue;
      if (!offlineSince.has(row.id)) {
        offlineSince.set(row.id, startedAt);
      }
      if (isInStartupGrace()) continue;
      const since = offlineSince.get(row.id)!;
      if (now - since >= OFFLINE_ALERT_MS && !offlineAlertSent.has(row.id)) {
        offlineAlertSent.add(row.id);
        const timeText = row.last_seen_at
          ? new Date(row.last_seen_at).toISOString()
          : new Date(since).toISOString();
        await gateAlert(
          row.phone,
          'Gate bridge offline',
          `"${row.name}" has been offline since ${timeText}. Pulls, sends, relays and scheduled transfers fail until it reconnects.`,
          'gateFailures',
        ).catch(logged('bridge', 'Offline alert failed'));
      }
    }
  }

  function beginStop(): void {
    stopping = true;
  }

  function closeAll(code: number = dk.BRIDGE_CLOSE_CODES.SERVICE_RESTART): void {
    stopping = true;
    for (const entry of configTrials.values()) {
      clearTimeout(entry.timer);
    }
    for (const ws of [...allSockets]) {
      try {
        ws.close(code);
      } catch {
        ws.terminate();
      }
    }
    const timer = setTimeout(() => {
      for (const ws of [...allSockets]) {
        if (ws.readyState !== ws.CLOSED) {
          ws.terminate();
        }
      }
    }, SHUTDOWN_TERMINATE_MS);
    if (typeof timer.unref === 'function') timer.unref();
  }

  async function handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
    let decrementUnauth = () => {};
    const onSocketError = (err: Error) => {
      logger('bridge').debug`Bridge upgrade socket error: ${err.message}`;
    };
    socket.on('error', onSocketError);

    try {
      const pathname = (req.url ?? '').split('?')[0];
      if (pathname !== dk.BRIDGE_WS_PATH) {
        abortHandshake(socket, 404, 'Not found');
        return;
      }

      if (stopping || !config.transports.bridge.enabled) {
        abortHandshake(socket, 503, 'Service unavailable');
        return;
      }

      const reqHost = bridgeHostOf(req.headers.host);
      const allowedHost = Boolean(
        reqHost && (
          (PUBLIC_HOST && reqHost === bridgeHostOf(PUBLIC_HOST))
          || deps.isPublicHost?.(reqHost)
        ),
      );
      if (!allowedHost) {
        abortHandshake(socket, 403, 'Forbidden host');
        return;
      }

      const clientIp = dk.clientAddress(req.socket.remoteAddress, req.headers['x-forwarded-for'], config.server.trustProxy);
      const addrKey = addressKeyOf(clientIp);

      try {
        await upgradeLimiter.consume(addrKey);
      } catch {
        abortHandshake(socket, 429, 'Too many requests');
        return;
      }

      if (await isAuthRateLimited(addrKey)) {
        abortHandshake(socket, 429, 'Too many requests');
        return;
      }

      if ((unauthByAddr.get(addrKey) ?? 0) >= MAX_UNAUTH_PER_ADDR || unauthTotal >= MAX_UNAUTH_TOTAL) {
        abortHandshake(socket, 429, 'Too many requests');
        return;
      }

      const authHeader = req.headers.authorization;
      const match = typeof authHeader === 'string' ? AUTH_HEADER_RE.exec(authHeader) : null;
      if (!match) {
        abortHandshake(socket, 400, 'Malformed Authorization header');
        return;
      }
      const headerDeviceId = match[1];

      unauthTotal += 1;
      unauthByAddr.set(addrKey, (unauthByAddr.get(addrKey) ?? 0) + 1);
      let unauthCounted = true;
      decrementUnauth = () => {
        if (!unauthCounted) return;
        unauthCounted = false;
        unauthTotal = Math.max(0, unauthTotal - 1);
        const cur = (unauthByAddr.get(addrKey) ?? 1) - 1;
        if (cur <= 0) unauthByAddr.delete(addrKey);
        else unauthByAddr.set(addrKey, cur);
      };

      socket.once('close', decrementUnauth);
      socket.once('error', decrementUnauth);
      wss.handleUpgrade(req, socket, head, (ws) => {
        socket.off('close', decrementUnauth);
        socket.off('error', decrementUnauth);

        const xfh = typeof req.headers['x-forwarded-host'] === 'string'
          ? req.headers['x-forwarded-host'].split(',')[0]
          : undefined;
        const connectedHost = bridgeHostOf(xfh) || bridgeHostOf(req.headers.host) || bridgeHostOf(PUBLIC_HOST);

        const onWsError = (err: Error) => {
          logger('bridge').debug`Bridge WebSocket error (${headerDeviceId}): ${err.message}`;
        };
        ws.on('error', onWsError);
        socket.off('error', onSocketError);

        if (stopping) {
          decrementUnauth();
          ws.close(dk.BRIDGE_CLOSE_CODES.SERVICE_RESTART);
          return;
        }

        allSockets.add(ws);
        logger('bridge').debug`Bridge upgrade from ${addrKey} device=${headerDeviceId} ua=${String(req.headers['user-agent'] ?? '')}`;

        const nonce = crypto.randomBytes(32).toString('base64url');
        let welcomed = false;
        let authInFlight = false;
        let connHandle: dk.BridgeConnectionHandle | null = null;
        let loggedInvalidMsg = false;
        let loggedPendingId = false;

        let pingTimer: ReturnType<typeof setInterval> | null = null;
        let inactivityTimer: ReturnType<typeof setTimeout> | null = null;

        // Per-connection text rate limiter (10/s, burst 20)
        let textTokens = TEXT_BURST;
        let lastTextRefillAt = Date.now();

        // Per-connection binary outside-session counter (64 KiB/min)
        let binaryWindowStart = Date.now();
        let binaryBytesInWindow = 0;

        const resetInactivity = () => {
          if (inactivityTimer) clearTimeout(inactivityTimer);
          inactivityTimer = setTimeout(() => {
            ws.terminate();
          }, INACTIVITY_TIMEOUT_MS);
          if (typeof inactivityTimer.unref === 'function') inactivityTimer.unref();
        };

        const authTimer = setTimeout(() => {
          if (!welcomed) {
            void recordAuthFailure(addrKey);
            try {
              ws.close(dk.BRIDGE_CLOSE_CODES.AUTH_FAILED);
            } catch {
              ws.terminate();
            }
          }
        }, AUTH_DEADLINE_MS);
        if (typeof authTimer.unref === 'function') authTimer.unref();

        ws.on('pong', () => {
          if (welcomed) resetInactivity();
        });

        ws.on('close', () => {
          allSockets.delete(ws);
          clearTimeout(authTimer);
          if (pingTimer) clearInterval(pingTimer);
          if (inactivityTimer) clearTimeout(inactivityTimer);
          decrementUnauth();
          if (liveSockets.get(headerDeviceId) === ws) {
            liveSockets.delete(headerDeviceId);
            lastConnectedAt.set(headerDeviceId, Date.now());
            offlineSince.set(headerDeviceId, Date.now());
            dk.revokeOtaTokensForDevice(headerDeviceId);
            bridgeLinks.detach(headerDeviceId, connHandle ?? undefined);
          } else {
            removePending(headerDeviceId, ws);
          }
        });

        try {
          ws.send(JSON.stringify({
            type: 'challenge',
            v: 1,
            nonce,
            serverTime: new Date().toISOString(),
          }));
        } catch {
          ws.terminate();
          return;
        }

        ws.on('message', (data, isBinary) => {
          if (!welcomed) {
            if (isBinary) {
              void recordAuthFailure(addrKey);
              ws.close(dk.BRIDGE_CLOSE_CODES.AUTH_FAILED);
              return;
            }
            const raw = Buffer.isBuffer(data) ? data.toString('utf8') : String(data);
            if (Buffer.byteLength(raw, 'utf8') > dk.BRIDGE_MAX_TEXT_BYTES) {
              ws.close(dk.BRIDGE_CLOSE_CODES.MESSAGE_TOO_BIG);
              return;
            }
            const parsed = dk.parseDeviceMessage(raw);
            if (parsed.kind !== 'auth' || authInFlight) {
              void recordAuthFailure(addrKey);
              ws.close(dk.BRIDGE_CLOSE_CODES.AUTH_FAILED);
              return;
            }
            authInFlight = true;
            void handleAuth(parsed.msg);
            return;
          }

          resetInactivity();

          if (isBinary) {
            const buf = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
            if (liveSockets.get(headerDeviceId) === ws && bridgeLinks.handleBinary(headerDeviceId, buf, connHandle ?? undefined)) {
              return;
            }
            // Outside an active session: drop and enforce 64 KiB/min cap (`SB-9`)
            const size = buf.length;
            const now = Date.now();
            if (now - binaryWindowStart >= 60_000) {
              binaryWindowStart = now;
              binaryBytesInWindow = 0;
            }
            binaryBytesInWindow += size;
            if (binaryBytesInWindow > MAX_BINARY_OUTSIDE_SESSION_PER_MIN) {
              ws.close(dk.BRIDGE_CLOSE_CODES.POLICY_VIOLATION);
            }
            return;
          }

          // Text message rate limit (`SB-14`: 10/s, burst 20)
          const now = Date.now();
          const elapsedS = Math.max(0, (now - lastTextRefillAt) / 1000);
          textTokens = Math.min(TEXT_BURST, textTokens + elapsedS * TEXT_RATE_PER_S);
          lastTextRefillAt = now;
          if (textTokens < 1) {
            ws.close(dk.BRIDGE_CLOSE_CODES.POLICY_VIOLATION);
            return;
          }
          textTokens -= 1;

          const raw = Buffer.isBuffer(data) ? data.toString('utf8') : String(data);
          if (Buffer.byteLength(raw, 'utf8') > dk.BRIDGE_MAX_TEXT_BYTES) {
            ws.close(dk.BRIDGE_CLOSE_CODES.MESSAGE_TOO_BIG);
            return;
          }

          const parsed = dk.parseDeviceMessage(raw);
          if (parsed.kind === 'invalid') {
            if (!loggedInvalidMsg) {
              loggedInvalidMsg = true;
              logger('bridge').warn`Bridge ${headerDeviceId}: ignored invalid message`;
            }
            return;
          }
          if (parsed.kind === 'unknown') return;
          if (parsed.kind === 'auth') {
            ws.close(dk.BRIDGE_CLOSE_CODES.AUTH_FAILED);
            return;
          }

          if (liveSockets.get(headerDeviceId) === ws) {
            handleRegisteredMessage(headerDeviceId, parsed);
          } else {
            handlePendingMessage(headerDeviceId, parsed);
          }
        });

        async function handleAuth(authMsg: dk.AuthMsg): Promise<void> {
          try {
            if (usedNonces.has(nonce)) {
              await recordAuthFailure(addrKey);
              ws.close(dk.BRIDGE_CLOSE_CODES.AUTH_FAILED);
              return;
            }
            usedNonces.add(nonce);
            if (usedNonces.size > 10_000) {
              const first = usedNonces.values().next().value;
              if (first !== undefined) usedNonces.delete(first);
            }

            const verified = dk.verifyBridgeAuth(authMsg, {
              host: reqHost,
              nonce,
              headerDeviceId,
            });
            if (!verified.ok) {
              await recordAuthFailure(addrKey);
              logger('bridge').warn`Bridge ${headerDeviceId} auth failed (${verified.reason})`;
              ws.close(dk.BRIDGE_CLOSE_CODES.AUTH_FAILED);
              return;
            }

            let row: Awaited<ReturnType<typeof dk.getBridgeDevice>>;
            try {
              row = await dk.getBridgeDevice(store, verified.deviceId);
            } catch (err) {
              logger('bridge').warn`Bridge ${verified.deviceId} DB lookup failed: ${(err as Error).message}`;
              if (ws.readyState === ws.OPEN) {
                ws.close(dk.BRIDGE_CLOSE_CODES.TRY_AGAIN_LATER);
              }
              return;
            }
            if (ws.readyState !== ws.OPEN || stopping) {
              if (stopping && ws.readyState === ws.OPEN) ws.close(dk.BRIDGE_CLOSE_CODES.SERVICE_RESTART);
              return;
            }

            if (row) {
              if (row.revoked_at !== null) {
                ws.close(dk.BRIDGE_CLOSE_CODES.REVOKED);
                return;
              }
              if (verified.spkiBase64 !== row.public_key_spki) {
                await recordAuthFailure(addrKey);
                await maybeRecordAuthFailHistory(verified.deviceId, row.gate_phone);
                logger('bridge').warn`Bridge ${verified.deviceId} presented wrong public key`;
                ws.close(dk.BRIDGE_CLOSE_CODES.AUTH_FAILED);
                return;
              }

              const existingLive = liveSockets.get(verified.deviceId);
              if (existingLive && existingLive !== ws) {
                await maybeRecordDupHistory(verified.deviceId, row.gate_phone);
                const oldAlive = await pingForDuplicate(existingLive);
                if (ws.readyState !== ws.OPEN || stopping) {
                  if (stopping && ws.readyState === ws.OPEN) ws.close(dk.BRIDGE_CLOSE_CODES.SERVICE_RESTART);
                  return;
                }
                const currentLive = liveSockets.get(verified.deviceId);
                if (currentLive !== undefined && currentLive !== existingLive) {
                  ws.close(dk.BRIDGE_CLOSE_CODES.ALREADY_CONNECTED, 'REPLACED');
                  return;
                }
                if (oldAlive && currentLive === existingLive) {
                  ws.close(dk.BRIDGE_CLOSE_CODES.ALREADY_CONNECTED);
                  return;
                }
                if (currentLive === existingLive) {
                  const oldHandle = bridgeLinks.connectionOf(verified.deviceId);
                  if (oldHandle) bridgeLinks.detach(verified.deviceId, oldHandle);
                  liveSockets.delete(verified.deviceId);
                  try {
                    existingLive.close(dk.BRIDGE_CLOSE_CODES.REPLACED);
                  } catch {
                    existingLive.terminate();
                  }
                }
                try {
                  const freshRow = await dk.getBridgeDevice(store, verified.deviceId);
                  if (ws.readyState !== ws.OPEN || stopping) {
                    if (stopping && ws.readyState === ws.OPEN) ws.close(dk.BRIDGE_CLOSE_CODES.SERVICE_RESTART);
                    return;
                  }
                  if (!freshRow || freshRow.revoked_at !== null) {
                    ws.close(dk.BRIDGE_CLOSE_CODES.REVOKED);
                    return;
                  }
                  row = freshRow;
                } catch (err) {
                  logger('bridge').warn`Bridge ${verified.deviceId} DB re-check failed: ${(err as Error).message}`;
                  if (ws.readyState === ws.OPEN) ws.close(dk.BRIDGE_CLOSE_CODES.TRY_AGAIN_LATER);
                  return;
                }
              }

              if (bridgeLinks.onlineCount() >= MAX_LIVE_TOTAL) {
                ws.close(dk.BRIDGE_CLOSE_CODES.TRY_AGAIN_LATER);
                return;
              }

              welcomed = true;
              clearTimeout(authTimer);
              decrementUnauth();
              const connectedSince = new Date().toISOString();
              connHandle = makeConnHandle(ws, connectedSince);
              liveSockets.set(verified.deviceId, ws);
              bridgeLinks.attach(verified.deviceId, connHandle);

              const prevOfflineSince = offlineSince.get(verified.deviceId);
              offlineSince.delete(verified.deviceId);
              if (offlineAlertSent.delete(verified.deviceId) && prevOfflineSince !== undefined) {
                const mins = Math.max(1, Math.round((Date.now() - prevOfflineSince) / 60_000));
                await dk.addEvent(store, row.gate_phone, {
                  user: 'app',
                  action: 'bridge',
                  summary: `Bridge device back online after ${mins} min`,
                }).catch(logged('bridge', 'Back online history failed'));
              }

              if (ws.readyState !== ws.OPEN || stopping) {
                if (stopping && ws.readyState === ws.OPEN) ws.close(dk.BRIDGE_CLOSE_CODES.SERVICE_RESTART);
                return;
              }

              try {
                ws.send(JSON.stringify({ type: 'welcome', v: 1, state: 'assigned', pingSec: 30 }));
              } catch {
                ws.terminate();
                return;
              }
              otaTracker.markRebooted(verified.deviceId);
              const pendingTrial = configTrials.get(verified.deviceId);
              if (pendingTrial && pendingTrial.status === 'pending' && connHandle !== pendingTrial.connAtStart) {
                pendingTrial.reconnected = true;
              }
              startHeartbeat();
              return;
            }

            // Pending device (`AD-7`, `SB-14`)
            const existingPending = pendingDevices.get(verified.deviceId);
            if (existingPending && existingPending.ws !== ws) {
              const oldAlive = await pingForDuplicate(existingPending.ws);
              if (ws.readyState !== ws.OPEN || stopping) {
                if (stopping && ws.readyState === ws.OPEN) ws.close(dk.BRIDGE_CLOSE_CODES.SERVICE_RESTART);
                return;
              }
              if (liveSockets.has(verified.deviceId) || (pendingDevices.has(verified.deviceId) && pendingDevices.get(verified.deviceId) !== existingPending)) {
                ws.close(dk.BRIDGE_CLOSE_CODES.ALREADY_CONNECTED);
                return;
              }
              if (pendingDevices.get(verified.deviceId) === existingPending) {
                if (oldAlive) {
                  ws.close(dk.BRIDGE_CLOSE_CODES.ALREADY_CONNECTED);
                  return;
                }
                removePending(verified.deviceId, existingPending.ws);
                try {
                  existingPending.ws.close(dk.BRIDGE_CLOSE_CODES.REPLACED);
                } catch {
                  existingPending.ws.terminate();
                }
              }
            }

            let perAddrCount = 0;
            for (const p of pendingDevices.values()) {
              if (p.addrKey === addrKey) perAddrCount += 1;
            }
            if (perAddrCount >= MAX_PENDING_PER_ADDR) {
              if (!evictOldestPending(addrKey)) {
                ws.close(dk.BRIDGE_CLOSE_CODES.TRY_AGAIN_LATER);
                return;
              }
            }
            if (pendingDevices.size >= MAX_PENDING_TOTAL) {
              if (!evictOldestPending()) {
                ws.close(dk.BRIDGE_CLOSE_CODES.TRY_AGAIN_LATER);
                return;
              }
            }

            welcomed = true;
            clearTimeout(authTimer);
            decrementUnauth();

            if (!loggedPendingId) {
              loggedPendingId = true;
              logger('bridge').info`Pending bridge connected: ${verified.deviceId}`;
            }

            const now = Date.now();
            startHeartbeat();
            const pendingEntry: PendingBridgeDevice = {
              deviceId: verified.deviceId,
              spkiBase64: verified.spkiBase64,
              addrKey,
              ws,
              authAt: now,
              expiresAt: now + PENDING_TTL_MS,
              boardVariant: null,
              chipRev: null,
              keySource: null,
              firmware: null,
              features: [],
              linked: false,
              claimCodeHash: null,
              lastButtonAt: null,
              hasActiveConsoleAuth: false,
              pingTimer: pingTimer!,
              inactivityTimer: inactivityTimer!,
              expiryTimer: setTimeout(() => {}, 0),
              onPromoted: (handle) => { connHandle = handle; },
            };
            pendingDevices.set(verified.deviceId, pendingEntry);
            schedulePendingExpiry(pendingEntry);

            try {
              ws.send(JSON.stringify({ type: 'welcome', v: 1, state: 'pending', pingSec: 30 }));
            } catch {
              ws.terminate();
            }
          } catch (err) {
            logger('bridge').warn`Bridge ${headerDeviceId} auth error: ${(err as Error).message}`;
            try {
              if (ws.readyState === ws.OPEN) ws.close(1011);
            } catch {
              ws.terminate();
            }
          }
        }

        function startHeartbeat(): void {
          pingTimer = setInterval(() => {
            if (ws.readyState === ws.OPEN) {
              ws.ping();
            }
          }, PING_INTERVAL_MS);
          if (typeof pingTimer.unref === 'function') pingTimer.unref();
          resetInactivity();
        }

        function handleRegisteredMessage(deviceId: string, parsed: Exclude<dk.ParsedDeviceMsg, { kind: 'auth' | 'invalid' | 'unknown' }>): void {
          if (parsed.kind === 'admin_result') {
            const { radioChangedToUnknown } = bridgeLinks.handleAdminResult(deviceId, parsed.msg, connHandle ?? undefined);
            if (radioChangedToUnknown) {
              void maybeSendRadioCommandModeAlert(deviceId);
            }
            return;
          }

          if (parsed.kind === 'hello') {
            bridgeLinks.updateHello(deviceId, parsed.msg, connHandle ?? undefined);
            void syncBreakGlassOnHello(deviceId, parsed.msg.localUserGen, parsed.msg.features).catch(
              logged('bridge', 'Break-glass hello sync failed'),
            );
            void dk.syncBridgeHardwareIdentity(store, deviceId, {
              boardVariant: parsed.msg.boardVariant,
              keySource: parsed.msg.keySource,
              firmware: parsed.msg.firmware,
            }).then(async (sync) => {
              if (sync.mismatch) {
                logger('bridge').warn`Bridge ${deviceId} reported boardVariant=${sync.reportedVariant} vs stored=${sync.storedVariant}`;
                const row = await dk.getBridgeDevice(store, deviceId).catch(() => null);
                if (row?.gate_phone) {
                  await dk.addEvent(store, row.gate_phone, {
                    user: 'app',
                    action: 'bridge',
                    summary: `Bridge device ${dk.displayIdOf(deviceId)} reported a different board variant (${sync.reportedVariant} vs stored ${sync.storedVariant})`,
                  });
                }
              }
            }).catch(logged('bridge', 'Sync bridge hardware identity failed'));
            void dk.touchBridgeSeen(store, deviceId, parsed.msg.firmware).catch(logged('bridge', 'Touch bridge seen failed'));
            const trial = configTrials.get(deviceId);
            if (trial && trial.status === 'pending' && connHandle !== trial.connAtStart) {
              trial.reconnected = true;
              void checkTrialAfterReconnect(deviceId);
            }
            return;
          }

          if (parsed.kind === 'status') {
            const { radioChangedToUnknown } = bridgeLinks.updateStatus(deviceId, parsed.msg, connHandle ?? undefined);
            if (radioChangedToUnknown) {
              void maybeSendRadioCommandModeAlert(deviceId);
            }
            const trial = configTrials.get(deviceId);
            if (trial && trial.status === 'pending' && connHandle !== trial.connAtStart) {
              const rawLastChange = (parsed.msg as { lastChange?: unknown }).lastChange;
              if (rawLastChange === 'committed') {
                void finalizeConfigTrial(deviceId, 'committed');
              } else if (rawLastChange === 'reverted') {
                void finalizeConfigTrial(
                  deviceId,
                  'reverted',
                  'Bridge network change reverted after 300 s without reaching the server',
                );
              } else if (trial.reconnected && !trial.checkingStatus) {
                void checkTrialAfterReconnect(deviceId);
              }
            }
            return;
          }

          if (parsed.kind === 'session_ack') {
            bridgeLinks.handleSessionAck(deviceId, parsed.msg, connHandle ?? undefined);
            return;
          }

          if (parsed.kind === 'credit') {
            bridgeLinks.handleCredit(deviceId, parsed.msg, connHandle ?? undefined);
            return;
          }

          if (parsed.kind === 'error') {
            if (parsed.msg.code === 'serial_unavailable' || parsed.msg.code === 'usb_disconnected') {
              bridgeLinks.markSerialUnavailable(deviceId, false);
            } else if (parsed.msg.code === 'radio_command_mode') {
              const becameUnknown = bridgeLinks.markSerialUnavailable(deviceId, true);
              if (becameUnknown) {
                void maybeSendRadioCommandModeAlert(deviceId);
              }
            }
            bridgeLinks.handleError(deviceId, parsed.msg.code, connHandle ?? undefined);
            return;
          }

          if (parsed.kind === 'console_auth_start') {
            void handleConsoleAuthStart(deviceId, parsed.msg.id, false, addrKey, connectedHost).catch(
              logged('bridge', 'Console auth start failed'),
            );
            return;
          }

          if (parsed.kind === 'console_gate_assign') {
            void handleConsoleGateAssign(deviceId, parsed.msg.id, parsed.msg.gatePhone).catch(
              logged('bridge', 'Console gate assign failed'),
            );
            return;
          }

          if (parsed.kind === 'ota_request') {
            void handleOtaRequest(deviceId, parsed.msg.version).catch(
              logged('bridge', 'Console OTA request failed'),
            );
            return;
          }

          if (parsed.kind === 'ota_progress') {
            otaTracker.handleProgress(deviceId, parsed.msg);
            return;
          }

          if (parsed.kind === 'ota_result') {
            const otaStatus = otaTracker.handleResult(deviceId, parsed.msg);
            if (!parsed.msg.ok || !parsed.msg.restarting) {
              dk.revokeOtaTokensForDevice(deviceId);
            }
            void (async () => {
              const row = await dk.getBridgeDevice(store, deviceId).catch(() => null);
              const action = parsed.msg.ok
                ? 'ota_completed'
                : (otaStatus.state === 'aborted' ? 'ota_aborted' : 'ota_failed');
              await dk.writeBridgeAudit(store, {
                deviceId,
                gatePhone: row?.gate_phone ?? null,
                action,
                detail: {
                  releaseId: parsed.msg.releaseId,
                  ok: parsed.msg.ok,
                  ...(parsed.msg.error && { error: parsed.msg.error }),
                  ...(parsed.msg.restarting !== undefined && { restarting: parsed.msg.restarting }),
                },
              });
              if (row?.gate_phone) {
                await dk.addEvent(store, row.gate_phone, {
                  user: 'app',
                  action: 'bridge',
                  summary: parsed.msg.ok
                    ? `Bridge firmware OTA (${parsed.msg.releaseId}) succeeded${parsed.msg.restarting ? ' (restarting)' : ''}`
                    : `Bridge firmware OTA (${parsed.msg.releaseId}) failed: ${parsed.msg.error || 'unknown error'}`,
                });
              }
            })().catch(logged('bridge', 'OTA result audit failed'));
          }
        }

        function handlePendingMessage(deviceId: string, parsed: Exclude<dk.ParsedDeviceMsg, { kind: 'auth' | 'invalid' | 'unknown' }>): void {
          const entry = pendingDevices.get(deviceId);
          if (!entry || entry.ws !== ws) return;

          if (parsed.kind === 'hello') {
            entry.boardVariant = parsed.msg.boardVariant;
            entry.chipRev = parsed.msg.chipRev;
            entry.keySource = parsed.msg.keySource;
            entry.firmware = parsed.msg.firmware;
            entry.features = [...parsed.msg.features];
            entry.linked = parsed.msg.linked;
            entry.claimCodeHash = parsed.msg.linked ? null : (parsed.msg.claimCodeHash ?? entry.claimCodeHash);
            return;
          }

          if (parsed.kind === 'console_auth_start') {
            void handleConsoleAuthStart(deviceId, parsed.msg.id, true, addrKey, connectedHost).catch(
              logged('bridge', 'Pending console auth start failed'),
            );
            return;
          }

          if (parsed.kind === 'button') {
            if (entry.features.includes('boot_button')) {
              const now = Date.now();
              entry.lastButtonAt = now;
              entry.expiresAt = Math.min(entry.authAt + PENDING_MAX_TTL_MS, now + PENDING_TTL_MS);
              schedulePendingExpiry(entry);
            }
          }
        }
      });
    } catch (err) {
      socket.off('close', decrementUnauth);
      socket.off('error', decrementUnauth);
      decrementUnauth();
      logger('bridge').debug`Bridge handleUpgrade failed: ${(err as Error).message}`;
      abortHandshake(socket, 400, 'Upgrade failed');
    }
  }

  return {
    handleUpgrade,
    beginStop,
    closeAll,
    checkOffline,
    getPending,
    getPendingInfo,
    closePending,
    promotePendingToRegistered,
    disconnectLive,
    revokeLive,
    pushState,
    pushLocalUserSet,
    otaTracker,
    getPendingConsoleAuth,
    resolveConsoleAuthChallenge,
    consumeClaimAttempt,
    resetClaimFailures,
    consumeUserRegistration,
    consumeAdminRead,
    consumeAdminWrite,
    startConfigTrial,
    getConfigTrial,
    clearConfigTrial,
    isInStartupGrace,
    wasRecentlyConnected,
    pendingCount: () => pendingDevices.size,
  };
}

export type BridgesModule = ReturnType<typeof createBridges>;
