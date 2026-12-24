/**
 * @module web/bridges/helpers
 *
 * Shared constants, types, host/IP normalization, and upgrade-abort helper for serial bridges.
 */
import net from 'node:net';
import type { Duplex } from 'node:stream';
import type { WebSocket } from 'ws';
import type * as dk from '../../index.ts';
import { normalizeHostHeader } from '../auth.ts';
import type { ContextModule } from '../context.ts';
import type { MailModule } from '../mail.ts';

export type BridgesDeps = ContextModule &
  Pick<MailModule, 'gateAlert'> & {
    isPublicHost?: (host: string) => boolean;
    otaFetch?: typeof fetch;
  };

export const UPGRADE_WINDOW_S = 15 * 60;
export const AUTH_DEADLINE_MS = 10_000;
export const PING_INTERVAL_MS = 30_000;
export const INACTIVITY_TIMEOUT_MS = 75_000;
export const DC8_PING_TIMEOUT_MS = 5_000;
export const PENDING_TTL_MS = 10 * 60_000;
export const PENDING_MAX_TTL_MS = 30 * 60_000;
export const BOOT_BUTTON_WINDOW_MS = 120_000;
export const STARTUP_GRACE_MS = 60_000;
export const OFFLINE_ALERT_MS = 15 * 60_000;
export const SHUTDOWN_TERMINATE_MS = 2_000;
export const CONFIG_TRIAL_TIMEOUT_MS = 900_000;
export const CONSOLE_AUTH_TTL_MS = 300_000;

export const MAX_UNAUTH_PER_ADDR = 8;
export const MAX_UNAUTH_TOTAL = 256;
export const MAX_PENDING_PER_ADDR = 5;
export const MAX_PENDING_TOTAL = 200;
export const MAX_LIVE_TOTAL = 500;
export const MAX_BINARY_OUTSIDE_SESSION_PER_MIN = 65_536;
export const TEXT_RATE_PER_S = 10;
export const TEXT_BURST = 20;

export const AUTH_HEADER_RE = /^DKS-Bridge ([0-9a-f]{16})$/;
// Anchored character-class host patterns bounded by DNS/HTTP header lengths.
// eslint-disable-next-line security/detect-unsafe-regex -- bounded literal host validation
export const VALID_HOST_RE = /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?(?::\d{1,5})?$/;
// eslint-disable-next-line security/detect-unsafe-regex -- bounded literal IPv6 host validation
export const VALID_IPV6_HOST_RE = /^\[[0-9a-f:]+\](?::\d{1,5})?$/;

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
  const raw = String(ip || '')
    .trim()
    .toLowerCase();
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

export function abortHandshake(socket: Duplex, status: number, message: string): void {
  if (socket.destroyed || !socket.writable) {
    socket.destroy();
    return;
  }
  const reason =
    status === 400
      ? 'Bad Request'
      : status === 403
        ? 'Forbidden'
        : status === 404
          ? 'Not Found'
          : status === 429
            ? 'Too Many Requests'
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

export interface ConfigTrialEntry {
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

export interface ConsoleSessionEntry {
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
  expiryTimer?: ReturnType<typeof setTimeout>;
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
