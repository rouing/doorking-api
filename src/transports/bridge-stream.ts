/**
 * @module src/transports/bridge-stream
 *
 * In-memory registry (`createBridgeLinks`) for live DoorKing ESP32-P4 Serial Bridge
 * connections, `SB-10` session open/close over `DuplexLike` + `byteStreamOf`,
 * `TC-1` timing, `TC-3` trigger scanner, and `SB-11` error text constants.
 */
import { EventEmitter } from 'node:events';
import type { z } from 'zod';
import {
  bridgeStateOf,
  displayIdOf,
  type BridgeBoardVariant,
  type BridgeDeviceInfo,
  type BridgeDeviceRow,
  type BridgeKeySource,
  type BridgeLinkType,
  type BridgeRadioState,
  type StickUpdateState,
} from '../bridge-devices.ts';
import {
  BRIDGE_MAX_BINARY_BYTES,
  BRIDGE_MAX_TEXT_BYTES,
  RC_RESULT_SCHEMAS,
  type AdminResultMsg,
  type CreditMsg,
  type HelloMsg,
  type SessionAckMsg,
  type StatusMsg,
} from '../bridge-protocol.ts';
import { logger } from '../logging.ts';
import { abortProtocolError, byteStreamOf, linkError, type DuplexLike } from './node-stream.ts';
import {
  S30_GAP_LEN,
  S30_HEADER_LEN,
  S30_IMAGE_SIZE,
  S30_NAMES_LEN,
  S30_PHONE_LEN,
  type ByteStream,
  type Series30Timing,
} from '@rouing/doorking-protocol/series30';

// --- TC-1 provisional timing for 19200 half-duplex LoRa bridge link ---
export const SERIAL_BRIDGE_TIMING: Readonly<Series30Timing> = Object.freeze({
  preFlushMs: 1500,
  handshakeMs: 400,
  commMs: 400,
  retryTimeoutMs: 10_000,
  idleTimeoutMs: 20_000,
  relayPreFlushMs: 500,
  relaySetDelayMs: 50,
  relayResponseMs: 30_000,
  sendWireMs: 204_000,
  abortDelayMs: 3000,
  sessionRetries: 3,
});

// --- TC-3 radio trigger guard ---
export type BridgeTriggerSection = 'header' | 'names' | 'phone' | 'cards';
export const BRIDGE_TRIGGER = Buffer.from('+++\r\n');
export const BRIDGE_TRIGGER_MODE: 'stream' | 'off' = 'stream';

const STAMP_START = 0x15;
const STAMP_END = 0x1d;

function matchesTriggerAt(buf: Uint8Array, at: number, useStampWildcards: boolean): boolean {
  const len = BRIDGE_TRIGGER.length;
  if (at + len > buf.length) return false;
  if (useStampWildcards && !(at >= STAMP_START && at + len <= STAMP_END)) {
    for (let k = 0; k < len; k++) {
      const pos = at + k;
      if (pos >= STAMP_START && pos < STAMP_END) continue;
      if (buf[pos] !== BRIDGE_TRIGGER[k]) return false;
    }
    return true;
  }
  for (let k = 0; k < len; k++) {
    if (buf[at + k] !== BRIDGE_TRIGGER[k]) return false;
  }
  return true;
}

/**
 * Scans a 131,072-byte Series-30 board image for `BRIDGE_TRIGGER` (`+++\r\n`).
 * Applies stamp wildcards (`0x15..0x1C` when crossing boundaries), treats the `0x1380`-byte pad as `0xFF`,
 * and covers both firmware `0x32` and non-`0x32` header tails. Returns the first offending section or `null`.
 */
export function scanBridgeImageForTrigger(
  image: Uint8Array,
  mode: 'stream' | 'off' = BRIDGE_TRIGGER_MODE,
): BridgeTriggerSection | null {
  if (mode === 'off') return null;
  const len = BRIDGE_TRIGGER.length;
  const namesEnd = Math.min(S30_NAMES_LEN, image.length);
  for (let i = 0; i <= namesEnd - len; i++) {
    if (matchesTriggerAt(image, i, true)) {
      return i < S30_HEADER_LEN ? 'header' : 'names';
    }
  }
  const phoneStart = S30_NAMES_LEN + S30_GAP_LEN;
  const cardsStart = phoneStart + S30_PHONE_LEN;
  const totalEnd = Math.min(S30_IMAGE_SIZE, image.length);
  for (let i = phoneStart; i <= totalEnd - len; i++) {
    if (matchesTriggerAt(image, i, false)) {
      return i < cardsStart ? 'phone' : 'cards';
    }
  }
  return null;
}

// --- SB-11 error texts ---
export const BRIDGES_OFF = 'Serial bridge gate connections are turned off on this server';
export const BRIDGE_OFFLINE =
  "The gate's bridge device is offline. Check its power and network cable; the gate can be reached again as soon as the bridge reconnects.";
export const BRIDGE_NOT_READY =
  "The gate's bridge device is online but its serial adapter is not ready. Check the radio stick on the bridge.";
export const BRIDGE_REVOKED =
  "This gate's bridge device was revoked. A gate admin can choose a replacement in System Settings → Gate login.";
export const BRIDGE_NONE =
  'This gate has no bridge device. A gate admin can choose one in System Settings → Gate login.';
export const BRIDGE_DISCONNECTED = "The gate's bridge device disconnected.";
export const BRIDGE_NO_ACK = "The gate's bridge device did not answer.";
export const BRIDGE_SESSION_OPEN =
  "The gate's bridge device still has an earlier connection open. Try again in a moment.";
export const BRIDGE_LOST_DURING_SEND =
  'The bridge device disconnected during the send, so the gate may hold a partly written directory. Pull residents as soon as the bridge is back online, then send again.';
export const BRIDGE_PULL_UNSAFE =
  "The gate's directory, as last read, contains a byte sequence that switches the gate's radio link into command mode, so it cannot be pulled over the bridge. Pull it on site over Web Serial.";
export const BRIDGE_OFFLINE_RESIDENT =
  'The gate is offline right now. Try again later or use your entry code.';
export const BRIDGE_BUSY = 'The bridge is busy with a radio command. Try again in a moment.';
export const BRIDGE_IN_USE =
  "The gate's bridge is in use by a pull, send, relay call or update. Try again when it ends.";
export const BRIDGE_RADIO_UPDATE_MODE =
  'The radio stick answered as if it were in firmware update mode. Nothing more was sent. Unplug the stick and plug it back in without pressing KEY.';

export const BRIDGE_FAULT = (code: string): string =>
  `The gate's bridge device reported a serial fault (${code}).`;
export const BRIDGE_IMAGE_UNSAFE = (section: 'header' | 'names' | 'phone' | 'cards'): string =>
  `This directory contains a byte sequence that switches the gate's radio link into command mode (in the ${section} section), so it cannot be sent over the bridge. Change the entry that contains it, or send on site over Web Serial.`;

export type RcAdminOp = keyof typeof RC_RESULT_SCHEMAS;
export type RcAdminResult<Op extends RcAdminOp> = z.infer<(typeof RC_RESULT_SCHEMAS)[Op]>;

export interface BridgeAdminFailureExtra {
  message?: string;
  field?: string;
  index?: number;
  command?: string;
  reason?: string;
  radio?: BridgeRadioState;
  exitConfirmed?: boolean;
  results?: Array<{ command: string; reply: string; ok: boolean }>;
}

export type BridgeAdminError = Error & {
  status: number;
  code: string;
  radio?: BridgeRadioState;
  exitConfirmed?: boolean;
  results?: Array<{ command: string; reply: string; ok: boolean }>;
  field?: string;
  index?: number;
};

const VALID_RADIO_STATES = new Set<string>(['ok', 'busy', 'unknown', 'updating', 'replug_needed']);

/** Maps an `AC-30` / `RC-13` / transport failure code into an HTTP-status-carrying `BridgeAdminError`. */
export function bridgeAdminFailure(
  code: string,
  extra?: BridgeAdminFailureExtra,
): BridgeAdminError {
  let status: number;
  let constant: string;
  let message: string;

  switch (code) {
    case 'offline':
      status = 503;
      constant = 'BRIDGE_OFFLINE';
      message = BRIDGE_OFFLINE;
      break;
    case 'busy':
    case 'in_flight':
      status = 409;
      constant = 'BRIDGE_ADMIN_BUSY';
      message = 'Another change to this bridge is in progress. Try again when it finishes.';
      break;
    case 'session_open':
      status = 409;
      constant = 'BRIDGE_IN_USE';
      message = BRIDGE_IN_USE;
      break;
    case 'unsupported':
    case 'not_implemented':
      status = 501;
      constant = 'BRIDGE_ADMIN_UNSUPPORTED';
      message =
        "This bridge's firmware does not support remote administration. Update the bridge's firmware.";
      break;
    case 'radio_unverified':
    case 'radio_profile_unverified':
      status = 409;
      constant = 'BRIDGE_RADIO_UNVERIFIED';
      message = "AT control is disabled until the radio's replies are verified on the bench.";
      break;
    case 'radio_query_unsupported':
      status = 409;
      constant = 'BRIDGE_RADIO_QUERY_UNSUPPORTED';
      message =
        "Reading the radio's settings is not available yet. The settings shown are the last ones this server set.";
      break;
    case 'radio_update_mode':
      status = 409;
      constant = 'BRIDGE_RADIO_UPDATE_MODE';
      message = BRIDGE_RADIO_UPDATE_MODE;
      break;
    case 'radio_no_entry_reply':
      status = 502;
      constant = 'BRIDGE_RADIO_NO_ENTRY';
      message =
        'The radio did not confirm command mode, so nothing was sent. It may be in command mode now: use Recover radio.';
      break;
    case 'radio_no_reply':
    case 'radio_bad_reply':
      status = 502;
      constant = 'BRIDGE_RADIO_NO_REPLY';
      message =
        'The radio stopped answering during the commands. Nothing more was sent, and the radio may still be in command mode: use Recover radio.';
      break;
    case 'e220_readback_failed':
      status = 502;
      constant = 'BRIDGE_RADIO_NO_REPLY';
      message = 'Settings were written but could not be confirmed. Read the radio again.';
      break;
    case 'radio_line_busy':
      status = 503;
      constant = 'BRIDGE_RADIO_LINE_BUSY';
      message =
        'The serial line to the gate is not quiet, or a board session was cut short less than a minute ago. Nothing was sent. Try again in a minute.';
      break;
    case 'radio_command_rejected': {
      status = 422;
      constant = 'BRIDGE_RADIO_REJECTED';
      const idx = extra?.index;
      if (idx !== undefined) {
        const cmdPart = extra?.command ? ` ("${extra.command}")` : '';
        const reasonPart = extra?.reason ? `: ${extra.reason}` : '';
        message = `Radio command ${idx + 1}${cmdPart} is not allowed${reasonPart}.`;
      } else {
        message = 'Radio command is not allowed.';
      }
      break;
    }
    case 'not_registered':
      status = 409;
      constant = 'BRIDGE_NOT_REGISTERED';
      message =
        'The bridge has not yet learned that it is registered. Wait a moment and try again.';
      break;
    case 'serial_unavailable':
      status = 503;
      constant = 'BRIDGE_NOT_READY';
      message = BRIDGE_NOT_READY;
      break;
    case 'usb_disconnected':
      status = 503;
      constant = 'BRIDGE_USB_UNPLUGGED';
      message =
        'The radio stick was unplugged during the operation. Plug it back in and check the radio state.';
      break;
    case 'save_failed':
      status = 502;
      constant = 'BRIDGE_SAVE_FAILED';
      message = 'The bridge could not save the setting.';
      break;
    case 'timeout':
      status = 504;
      constant = 'BRIDGE_ADMIN_TIMEOUT';
      message =
        "The bridge did not answer in time. If you changed a setting, read the bridge's status before trying again.";
      break;
    case 'lost':
      status = 502;
      constant = 'BRIDGE_ADMIN_LOST';
      message =
        "The bridge disconnected before it answered. The change may or may not have been applied; read the bridge's status before trying again.";
      break;
    case 'revoked':
      status = 409;
      constant = 'BRIDGE_REVOKED';
      message = BRIDGE_REVOKED;
      break;
    case 'rate_limited':
      status = 429;
      constant = 'BRIDGE_ADMIN_RATE';
      message = 'Too many bridge requests. Try again in a minute.';
      break;
    case 'ota_not_active':
      status = 409;
      constant = 'OTA_NOT_ACTIVE';
      message = extra?.message || 'No firmware update is currently in progress on this bridge.';
      break;
    case 'invalid_arg':
    case 'invalid_field':
    case 'invalid_request':
    case 'bad_request':
      status = 400;
      constant = 'BAD_REQUEST';
      message = extra?.message || 'Invalid bridge admin request.';
      break;
    default:
      status = 502;
      constant = 'BRIDGE_ADMIN_REFUSED';
      message = `The bridge refused the request (${code}).`;
      logger('bridge').error`Bridge admin refused with code ${code}`;
      break;
  }

  const err = new Error(message) as BridgeAdminError;
  err.status = status;
  err.code = constant;
  if (extra?.radio !== undefined) {
    err.radio = extra.radio;
  }
  if (extra?.exitConfirmed !== undefined) err.exitConfirmed = extra.exitConfirmed;
  if (extra?.results !== undefined) err.results = extra.results;
  if (extra?.field !== undefined) err.field = extra.field;
  if (extra?.index !== undefined) err.index = extra.index;
  return err;
}

export interface BridgeConnectionHandle {
  connectedSince: string;
  sendText: (msg: Record<string, unknown>) => boolean;
  sendBinary: (data: Buffer) => boolean;
  ping: () => boolean;
  close: (code?: number, reason?: string) => void;
  terminate: () => void;
}

export interface BridgeLiveStatus {
  online: true;
  serialReady: boolean;
  boardVariant: BridgeBoardVariant | null;
  chipRev: string | null;
  keySource: BridgeKeySource | null;
  firmware: string | null;
  board: string | null;
  link: BridgeLinkType | null;
  wifiRssi: number | null;
  uptimeS: number | null;
  serialBaud: number | null;
  counters: { rxBytes: number; txBytes: number; dropped: number } | null;
  radio: BridgeRadioState | null;
  features: string[];
  linked: boolean;
  localUserGen: number;
  claimCodeHash: string | null;
  connectedSince: string;
  lastSeenAt: string;
  adminInFlight: string | null;
  stickUpdate: StickUpdateState | null;
}

interface LinkRecord {
  conn: BridgeConnectionHandle;
  status: BridgeLiveStatus;
}

export interface BridgeLinksOptions {
  creditWindowBytes?: number;
  ackTimeoutMs?: number;
  busyTimeoutMs?: number;
  busyPollMs?: number;
  closeTimeoutMs?: number;
  offlineWaitMs?: number;
  graceMs?: number;
  isInGrace?: (deviceId: string) => boolean;
}

export interface BridgeOpenOptions {
  creditWindowBytes?: number;
  signal?: AbortSignal;
}

export interface BridgeLinks {
  attach(deviceId: string, conn: BridgeConnectionHandle, initial?: Partial<BridgeLiveStatus>): void;
  detach(deviceId: string, conn?: BridgeConnectionHandle): boolean;
  connectionOf(deviceId: string): BridgeConnectionHandle | null;
  isOnline(deviceId: string): boolean;
  isReady(deviceId: string): boolean;
  hasActiveSession(deviceId: string): boolean;
  statusOf(deviceId: string): BridgeLiveStatus | null;
  updateHello(
    deviceId: string,
    hello: HelloMsg,
    conn?: BridgeConnectionHandle,
  ): { becameReady: boolean };
  updateStatus(
    deviceId: string,
    status: StatusMsg,
    conn?: BridgeConnectionHandle,
  ): { becameReady: boolean; radioChangedToUnknown: boolean };
  markSerialUnavailable(deviceId: string, radioUnknown?: boolean): boolean;
  clearClaimCodeHash(deviceId: string): void;
  setAdminInFlight(deviceId: string, op: string | null): void;
  isBridgeAdminInFlight(deviceId: string): boolean;
  setStickUpdate(deviceId: string, stickUpdate: StickUpdateState | null): void;
  isInStartupGrace(): boolean;
  onReady(listener: (deviceId: string) => void): () => void;
  sendControl(deviceId: string, msg: Record<string, unknown>): boolean;
  nextSessionId(deviceId: string): number;
  open(deviceId: string, options?: BridgeOpenOptions): Promise<ByteStream>;
  adminCall<Op extends RcAdminOp>(
    deviceId: string,
    op: Op,
    payload?: Record<string, unknown>,
    opts?: { timeoutMs?: number },
  ): Promise<RcAdminResult<Op>>;
  adminCall<T = unknown>(
    deviceId: string,
    op: string,
    payload?: Record<string, unknown>,
    opts?: { timeoutMs?: number },
  ): Promise<T>;
  handleAdminResult(
    deviceId: string,
    msg: AdminResultMsg,
    conn?: BridgeConnectionHandle,
  ): { radioChangedToUnknown: boolean };
  handleSessionAck(deviceId: string, ack: SessionAckMsg, conn?: BridgeConnectionHandle): void;
  handleCredit(deviceId: string, credit: CreditMsg, conn?: BridgeConnectionHandle): void;
  handleBinary(deviceId: string, data: Uint8Array, conn?: BridgeConnectionHandle): boolean;
  handleError(deviceId: string, code: string, conn?: BridgeConnectionHandle): void;
  onlineCount(): number;
  onlineIds(): string[];
}

interface QueuedWrite {
  data: Uint8Array;
  offset: number;
  callback: (err?: Error | null) => void;
}

interface ActiveSession {
  state: 'opening' | 'open' | 'closing';
  conn: BridgeConnectionHandle;
  sessionId: number;
  pendingId: number;
  creditWindowBytes: number;
  totalSent: number;
  deviceWritten: number;
  socketClosed: boolean;
  duplex: EventEmitter & DuplexLike;
  queuedWrites: QueuedWrite[];
  ackWaiter?: { resolve: (ack: SessionAckMsg) => void; reject: (err: Error) => void };
  busyWake?: (err?: Error) => void;
  closeWaiter?: () => void;
}

interface ActiveAdminCall {
  id: number;
  op: string;
  conn: BridgeConnectionHandle;
  timer: ReturnType<typeof setTimeout>;
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
}

/** Creates the in-memory registry of live authenticated registered bridge connections. */
export function createBridgeLinks(options: BridgeLinksOptions = {}): BridgeLinks {
  const defaultCreditWindowBytes = options.creditWindowBytes ?? 2048;
  const ackTimeoutMs = options.ackTimeoutMs ?? 5000;
  const busyTimeoutMs = options.busyTimeoutMs ?? 25_000;
  const busyPollMs = options.busyPollMs ?? 2000;
  const closeTimeoutMs = options.closeTimeoutMs ?? 5000;
  const offlineWaitMs = options.offlineWaitMs ?? 20_000;
  const graceMs = options.graceMs ?? 60_000;
  const createdAt = Date.now();

  const links = new Map<string, LinkRecord>();
  const readyListeners = new Set<(deviceId: string) => void>();
  const sessionCounters = new Map<string, number>();
  const adminCounters = new Map<string, number>();
  const lastDetachedAt = new Map<string, number>();
  const sessions = new Map<string, ActiveSession>();
  const adminCalls = new Map<string, ActiveAdminCall>();

  function isInStartupGrace(): boolean {
    if (options.isInGrace?.('')) return true;
    return Date.now() - createdAt < graceMs;
  }

  function inGrace(deviceId: string): boolean {
    if (options.isInGrace?.(deviceId)) return true;
    const now = Date.now();
    if (now - createdAt < graceMs) return true;
    const detached = lastDetachedAt.get(deviceId);
    return detached !== undefined && now - detached < graceMs;
  }

  function emitReady(deviceId: string): void {
    for (const listener of [...readyListeners]) {
      try {
        listener(deviceId);
      } catch {
        // listener errors must not break registry updates
      }
    }
  }

  function attach(
    deviceId: string,
    conn: BridgeConnectionHandle,
    initial: Partial<BridgeLiveStatus> = {},
  ): void {
    const staleAdmin = adminCalls.get(deviceId);
    if (staleAdmin && staleAdmin.conn !== conn) {
      clearTimeout(staleAdmin.timer);
      adminCalls.delete(deviceId);
      staleAdmin.reject(bridgeAdminFailure('lost'));
    }
    const nowIso = new Date().toISOString();
    const status: BridgeLiveStatus = {
      online: true,
      serialReady: initial.serialReady ?? false,
      boardVariant: initial.boardVariant ?? null,
      chipRev: initial.chipRev ?? null,
      keySource: initial.keySource ?? null,
      firmware: initial.firmware ?? null,
      board: initial.board ?? null,
      link: initial.link ?? null,
      wifiRssi: initial.wifiRssi ?? null,
      uptimeS: initial.uptimeS ?? null,
      serialBaud: initial.serialBaud ?? null,
      counters: initial.counters ?? null,
      radio: initial.radio ?? null,
      features: initial.features ? [...initial.features] : [],
      linked: initial.linked ?? false,
      localUserGen: initial.localUserGen ?? 0,
      claimCodeHash: initial.linked ? null : (initial.claimCodeHash ?? null),
      connectedSince: conn.connectedSince || nowIso,
      lastSeenAt: initial.lastSeenAt ?? nowIso,
      adminInFlight: initial.adminInFlight ?? null,
      stickUpdate: initial.stickUpdate ?? null,
    };
    links.set(deviceId, { conn, status });
    if (status.serialReady) emitReady(deviceId);
  }

  function failPendingWrites(session: ActiveSession, err: Error): void {
    const writes = session.queuedWrites.splice(0, session.queuedWrites.length);
    for (const w of writes) w.callback(err);
  }

  function flushQueuedWrites(session: ActiveSession): void {
    const done: Array<(err?: Error | null) => void> = [];
    while (session.queuedWrites.length > 0) {
      if (session.socketClosed || session.state !== 'open') {
        failPendingWrites(
          session,
          linkError(BRIDGE_DISCONNECTED, 502, undefined, 'BRIDGE_DISCONNECTED'),
        );
        return;
      }
      const available = Math.max(
        0,
        session.creditWindowBytes - (session.totalSent - session.deviceWritten),
      );
      if (available <= 0) break;
      const entry = session.queuedWrites[0];
      if (!entry) break;
      const remaining = entry.data.length - entry.offset;
      if (remaining <= 0) {
        session.queuedWrites.shift();
        done.push(entry.callback);
        continue;
      }
      const chunkLen = Math.min(remaining, available, BRIDGE_MAX_BINARY_BYTES);
      const slice = entry.data.subarray(entry.offset, entry.offset + chunkLen);
      const ok = session.conn.sendBinary(
        Buffer.from(slice.buffer, slice.byteOffset, slice.byteLength),
      );
      if (!ok) {
        const err = linkError(BRIDGE_DISCONNECTED, 502, undefined, 'BRIDGE_DISCONNECTED');
        failPendingWrites(session, err);
        for (const cb of done) cb(null);
        return;
      }
      session.totalSent += chunkLen;
      entry.offset += chunkLen;
      if (entry.offset >= entry.data.length) {
        session.queuedWrites.shift();
        done.push(entry.callback);
      }
    }
    for (const cb of done) cb(null);
  }

  function detach(deviceId: string, conn?: BridgeConnectionHandle): boolean {
    const rec = links.get(deviceId);
    if (!rec) return false;
    if (conn && rec.conn !== conn) return false;
    rec.status.claimCodeHash = null;
    links.delete(deviceId);
    lastDetachedAt.set(deviceId, Date.now());

    const activeAdmin = adminCalls.get(deviceId);
    if (activeAdmin && (!conn || activeAdmin.conn === conn)) {
      clearTimeout(activeAdmin.timer);
      adminCalls.delete(deviceId);
      activeAdmin.reject(bridgeAdminFailure('lost'));
    }

    const session = sessions.get(deviceId);
    if (session && (!conn || session.conn === conn)) {
      session.socketClosed = true;
      sessions.delete(deviceId);
      const err = linkError(BRIDGE_DISCONNECTED, 502, undefined, 'BRIDGE_DISCONNECTED');
      if (session.state === 'opening') {
        session.ackWaiter?.reject(err);
        session.busyWake?.(err);
      } else if (session.state === 'open') {
        failPendingWrites(session, err);
        session.duplex.emit('error', err);
        session.duplex.emit('close');
      } else if (session.state === 'closing') {
        session.closeWaiter?.();
      }
    }
    return true;
  }

  function connectionOf(deviceId: string): BridgeConnectionHandle | null {
    return links.get(deviceId)?.conn ?? null;
  }

  function isOnline(deviceId: string): boolean {
    return links.has(deviceId);
  }

  function isReady(deviceId: string): boolean {
    const rec = links.get(deviceId);
    return Boolean(rec && rec.status.serialReady);
  }

  function hasActiveSession(deviceId: string): boolean {
    return sessions.has(deviceId);
  }

  function statusOf(deviceId: string): BridgeLiveStatus | null {
    const rec = links.get(deviceId);
    if (!rec) return null;
    return {
      ...rec.status,
      features: [...rec.status.features],
      counters: rec.status.counters ? { ...rec.status.counters } : null,
    };
  }

  function updateHello(
    deviceId: string,
    hello: HelloMsg,
    conn?: BridgeConnectionHandle,
  ): { becameReady: boolean } {
    const rec = links.get(deviceId);
    if (!rec || (conn && rec.conn !== conn)) return { becameReady: false };
    const wasReady = rec.status.serialReady;
    rec.status.firmware = hello.firmware;
    rec.status.board = hello.board;
    rec.status.boardVariant = hello.boardVariant;
    rec.status.chipRev = hello.chipRev;
    rec.status.keySource = hello.keySource;
    rec.status.link = hello.link;
    rec.status.serialReady = hello.serialReady;
    rec.status.serialBaud = hello.serialBaud;
    rec.status.linked = hello.linked;
    rec.status.localUserGen = hello.localUserGen;
    rec.status.features = [...hello.features];
    rec.status.claimCodeHash = hello.linked
      ? null
      : (hello.claimCodeHash ?? rec.status.claimCodeHash);
    if (!hello.features.includes('wifi')) {
      rec.status.wifiRssi = null;
    }
    rec.status.lastSeenAt = new Date().toISOString();

    const becameReady = !wasReady && hello.serialReady;
    if (becameReady) emitReady(deviceId);
    return { becameReady };
  }

  function updateStatus(
    deviceId: string,
    msg: StatusMsg,
    conn?: BridgeConnectionHandle,
  ): { becameReady: boolean; radioChangedToUnknown: boolean } {
    const rec = links.get(deviceId);
    if (!rec || (conn && rec.conn !== conn))
      return { becameReady: false, radioChangedToUnknown: false };
    const wasReady = rec.status.serialReady;
    const prevRadio = rec.status.radio;
    rec.status.serialReady = msg.serialReady;
    rec.status.link = msg.link;
    rec.status.wifiRssi = rec.status.features.includes('wifi') ? (msg.wifiRssi ?? null) : null;
    rec.status.uptimeS = msg.uptimeS;
    rec.status.serialBaud = msg.serialBaud;
    rec.status.counters = { rxBytes: msg.rxBytes, txBytes: msg.txBytes, dropped: msg.dropped };
    rec.status.radio = msg.radio;
    rec.status.linked = msg.linked;
    rec.status.localUserGen = msg.localUserGen;
    if (msg.linked) {
      rec.status.claimCodeHash = null;
    }
    rec.status.lastSeenAt = new Date().toISOString();

    const becameReady = !wasReady && msg.serialReady;
    if (becameReady) emitReady(deviceId);
    const radioChangedToUnknown = prevRadio !== 'unknown' && msg.radio === 'unknown';
    return { becameReady, radioChangedToUnknown };
  }

  function markSerialUnavailable(deviceId: string, radioUnknown = false): boolean {
    const rec = links.get(deviceId);
    if (!rec) return false;
    rec.status.serialReady = false;
    rec.status.lastSeenAt = new Date().toISOString();
    let becameUnknown = false;
    if (radioUnknown) {
      becameUnknown = rec.status.radio !== 'unknown';
      rec.status.radio = 'unknown';
    }
    return becameUnknown;
  }

  function clearClaimCodeHash(deviceId: string): void {
    const rec = links.get(deviceId);
    if (rec) rec.status.claimCodeHash = null;
  }

  function setAdminInFlight(deviceId: string, op: string | null): void {
    const rec = links.get(deviceId);
    if (rec) rec.status.adminInFlight = op;
  }

  function isBridgeAdminInFlight(deviceId: string): boolean {
    if (adminCalls.has(deviceId)) return true;
    const rec = links.get(deviceId);
    return rec ? rec.status.adminInFlight !== null : false;
  }

  function nextAdminId(deviceId: string): number {
    const prev = adminCounters.get(deviceId) ?? 0;
    const next = prev >= 2147483647 ? 1 : prev + 1;
    adminCounters.set(deviceId, next);
    return next;
  }

  function handleAdminResult(
    deviceId: string,
    msg: AdminResultMsg,
    conn?: BridgeConnectionHandle,
  ): { radioChangedToUnknown: boolean } {
    const active = adminCalls.get(deviceId);
    if (!active || (conn && active.conn !== conn)) return { radioChangedToUnknown: false };
    if (msg.id !== active.id) {
      logger('bridge')
        .warn`Ignoring mismatched admin_result id ${msg.id} for ${deviceId} (expected ${active.id})`;
      return { radioChangedToUnknown: false };
    }

    clearTimeout(active.timer);
    adminCalls.delete(deviceId);
    const rec = links.get(deviceId);
    if (rec && rec.conn === active.conn && rec.status.adminInFlight === active.op) {
      rec.status.adminInFlight = null;
    }

    const prevRadio = rec?.status.radio;
    let nextRadio: BridgeRadioState | null | undefined = prevRadio;

    const raw = msg as Record<string, unknown>;
    const rawRadio =
      typeof raw.radio === 'string' && VALID_RADIO_STATES.has(raw.radio)
        ? (raw.radio as BridgeRadioState)
        : undefined;

    if (!msg.ok) {
      if (rec && (active.op === 'radio_at' || active.op === 'radio_recover') && rawRadio) {
        rec.status.radio = rawRadio;
        nextRadio = rawRadio;
      }
      const extra: BridgeAdminFailureExtra = {};
      if (rawRadio !== undefined) extra.radio = rawRadio;
      if (typeof raw.exitConfirmed === 'boolean') extra.exitConfirmed = raw.exitConfirmed;
      if (Array.isArray(raw.results)) {
        extra.results = raw.results as Array<{ command: string; reply: string; ok: boolean }>;
      }
      if (msg.field !== undefined) extra.field = msg.field;
      if (msg.index !== undefined) extra.index = msg.index;
      if (typeof raw.command === 'string') extra.command = raw.command;
      if (typeof raw.reason === 'string') extra.reason = raw.reason;
      active.reject(bridgeAdminFailure(msg.error ?? 'internal_error', extra));
      return {
        radioChangedToUnknown: Boolean(rec && prevRadio !== 'unknown' && nextRadio === 'unknown'),
      };
    }

    const schema = (RC_RESULT_SCHEMAS as Record<string, z.ZodType | undefined>)[active.op];
    if (schema) {
      const parsed = schema.safeParse(raw);
      if (!parsed.success) {
        logger('bridge')
          .warn`Invalid ${active.op} result schema: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`;
        active.reject(
          bridgeAdminFailure('internal_error', { message: `Invalid ${active.op} result` }),
        );
        return { radioChangedToUnknown: false };
      }
      const result = parsed.data as Record<string, unknown>;
      if (active.op === 'status_get') {
        const statusResult = result as RcAdminResult<'status_get'>;
        if (!statusResult.features.includes('wifi')) {
          statusResult.network.wifiSsid = null;
          statusResult.network.wifiRssi = null;
        }
        if (rec && rec.conn === active.conn) {
          const wasReady = rec.status.serialReady;
          rec.status.boardVariant = statusResult.boardVariant;
          rec.status.chipRev = statusResult.chipRev;
          rec.status.keySource = statusResult.keySource;
          rec.status.features = [...statusResult.features];
          rec.status.firmware = statusResult.firmware;
          rec.status.serialReady = statusResult.serial.ready;
          rec.status.serialBaud = statusResult.serial.baud;
          rec.status.link = statusResult.network.link;
          rec.status.wifiRssi = statusResult.features.includes('wifi')
            ? (statusResult.network.wifiRssi ?? null)
            : null;
          rec.status.radio = statusResult.radio.state;
          nextRadio = statusResult.radio.state;
          rec.status.linked = statusResult.config.linked;
          rec.status.uptimeS = statusResult.uptimeS;
          rec.status.counters = {
            rxBytes: statusResult.serial.rxBytes,
            txBytes: statusResult.serial.txBytes,
            dropped: statusResult.serial.dropped,
          };
          rec.status.lastSeenAt = new Date().toISOString();
          if (!wasReady && statusResult.serial.ready) emitReady(deviceId);
        }
      } else if (
        (active.op === 'radio_at' || active.op === 'radio_recover') &&
        rec &&
        rec.conn === active.conn
      ) {
        if (rawRadio) {
          rec.status.radio = rawRadio;
          nextRadio = rawRadio;
        }
      }
      active.resolve(result);
      return {
        radioChangedToUnknown: Boolean(rec && prevRadio !== 'unknown' && nextRadio === 'unknown'),
      };
    }

    active.resolve(raw);
    return { radioChangedToUnknown: false };
  }

  async function adminCall<T = unknown>(
    deviceId: string,
    op: string,
    payload: Record<string, unknown> = {},
    opts: { timeoutMs?: number } = {},
  ): Promise<T> {
    const rec = links.get(deviceId);
    if (!rec) {
      throw bridgeAdminFailure('offline');
    }
    if (isBridgeAdminInFlight(deviceId)) {
      throw bridgeAdminFailure('busy');
    }

    const id = nextAdminId(deviceId);
    const wireMsg = { ...payload, type: 'admin', id, op };
    if (Buffer.byteLength(JSON.stringify(wireMsg), 'utf8') > BRIDGE_MAX_TEXT_BYTES) {
      throw bridgeAdminFailure('invalid_arg', { message: 'Admin request exceeds 4096 bytes.' });
    }

    const defaultTimeoutMs = op === 'radio_at' || op === 'radio_recover' ? 30_000 : 15_000;
    const timeoutMs = opts.timeoutMs ?? defaultTimeoutMs;

    return await new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        const current = adminCalls.get(deviceId);
        if (current && current.id === id) {
          adminCalls.delete(deviceId);
          const currentRec = links.get(deviceId);
          if (
            currentRec &&
            currentRec.conn === rec.conn &&
            currentRec.status.adminInFlight === op
          ) {
            currentRec.status.adminInFlight = null;
          }
          reject(bridgeAdminFailure('timeout'));
        }
      }, timeoutMs);
      timer.unref?.();

      adminCalls.set(deviceId, {
        id,
        op,
        conn: rec.conn,
        timer,
        resolve: resolve as (value: unknown) => void,
        reject,
      });
      rec.status.adminInFlight = op;

      if (!rec.conn.sendText(wireMsg)) {
        clearTimeout(timer);
        adminCalls.delete(deviceId);
        if (rec.status.adminInFlight === op) {
          rec.status.adminInFlight = null;
        }
        reject(bridgeAdminFailure('lost'));
      }
    });
  }

  function setStickUpdate(deviceId: string, stickUpdate: StickUpdateState | null): void {
    const rec = links.get(deviceId);
    if (rec) rec.status.stickUpdate = stickUpdate;
  }

  function onReady(listener: (deviceId: string) => void): () => void {
    readyListeners.add(listener);
    return () => {
      readyListeners.delete(listener);
    };
  }

  function sendControl(deviceId: string, msg: Record<string, unknown>): boolean {
    const rec = links.get(deviceId);
    if (!rec) return false;
    return rec.conn.sendText(msg);
  }

  function nextSessionId(deviceId: string): number {
    const prev = sessionCounters.get(deviceId) ?? 0;
    const next = prev >= 2147483647 ? 1 : prev + 1;
    sessionCounters.set(deviceId, next);
    return next;
  }

  async function waitForReadyInGrace(deviceId: string, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) throw abortProtocolError(signal);
    if (isReady(deviceId)) return;
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    let unsub = () => {};
    const onAbort = () => {
      clearTimeout(timer);
      unsub();
      reject(abortProtocolError(signal as AbortSignal));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      unsub();
      if (!isOnline(deviceId)) reject(linkError(BRIDGE_OFFLINE, 503, undefined, 'BRIDGE_OFFLINE'));
      else if (!isReady(deviceId))
        reject(linkError(BRIDGE_NOT_READY, 503, undefined, 'BRIDGE_NOT_READY'));
      else resolve();
    }, offlineWaitMs);
    timer.unref?.();
    signal?.addEventListener('abort', onAbort, { once: true });
    unsub = onReady((readyId) => {
      if (readyId !== deviceId) return;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      unsub();
      resolve();
    });
    await promise;
  }

  function handleSessionAck(
    deviceId: string,
    ack: SessionAckMsg,
    conn?: BridgeConnectionHandle,
  ): void {
    const session = sessions.get(deviceId);
    if (!session || (conn && session.conn !== conn)) return;
    if (session.state === 'opening' && ack.id === session.pendingId && session.ackWaiter) {
      const waiter = session.ackWaiter;
      session.ackWaiter = undefined;
      waiter.resolve(ack);
    } else if (
      session.state === 'closing' &&
      ack.id === session.sessionId &&
      ack.state === 'closed'
    ) {
      session.closeWaiter?.();
    }
  }

  function handleCredit(deviceId: string, credit: CreditMsg, conn?: BridgeConnectionHandle): void {
    const session = sessions.get(deviceId);
    if (!session || session.state !== 'open' || credit.id !== session.sessionId) return;
    if (conn && session.conn !== conn) return;
    if (credit.written > session.deviceWritten) {
      session.deviceWritten = credit.written;
    }
    flushQueuedWrites(session);
  }

  function handleBinary(
    deviceId: string,
    data: Uint8Array,
    conn?: BridgeConnectionHandle,
  ): boolean {
    const session = sessions.get(deviceId);
    if (!session) return false;
    if (conn && session.conn !== conn) return false;
    if (session.state !== 'open') return true; // Drop pre-ack (or closing) binary frames per DC-11
    session.duplex.emit('data', data);
    return true;
  }

  function handleError(deviceId: string, code: string, conn?: BridgeConnectionHandle): void {
    if (code === 'radio_command_mode') {
      markSerialUnavailable(deviceId, true);
    }
    const session = sessions.get(deviceId);
    if (!session || (conn && session.conn !== conn)) return;
    const err = linkError(BRIDGE_FAULT(code), 502, undefined, 'BRIDGE_FAULT');
    if (session.state === 'opening') {
      sessions.delete(deviceId);
      session.ackWaiter?.reject(err);
      session.busyWake?.(err);
    } else if (session.state === 'open') {
      sessions.delete(deviceId);
      failPendingWrites(session, err);
      session.duplex.emit('error', err);
      session.duplex.emit('close');
    } else if (session.state === 'closing') {
      session.closeWaiter?.();
    }
  }

  async function open(deviceId: string, openOpts: BridgeOpenOptions = {}): Promise<ByteStream> {
    if (sessions.has(deviceId)) {
      logger('gate').error`Bridge ${deviceId} still has an open session`;
      throw linkError(BRIDGE_SESSION_OPEN, 502, undefined, 'BRIDGE_SESSION_OPEN');
    }

    const signal = openOpts.signal;
    if (signal?.aborted) throw abortProtocolError(signal);

    if (!isOnline(deviceId)) {
      if (inGrace(deviceId)) await waitForReadyInGrace(deviceId, signal);
      else throw linkError(BRIDGE_OFFLINE, 503, undefined, 'BRIDGE_OFFLINE');
    } else if (!isReady(deviceId)) {
      const liveStatus = statusOf(deviceId);
      if (liveStatus?.radio === 'updating' || liveStatus?.radio === 'replug_needed') {
        throw linkError(BRIDGE_IN_USE, 409, undefined, 'BRIDGE_IN_USE');
      }
      if (inGrace(deviceId)) await waitForReadyInGrace(deviceId, signal);
      else throw linkError(BRIDGE_NOT_READY, 503, undefined, 'BRIDGE_NOT_READY');
    }

    if (signal?.aborted) throw abortProtocolError(signal);

    const rec = links.get(deviceId);
    if (!rec) throw linkError(BRIDGE_OFFLINE, 503, undefined, 'BRIDGE_OFFLINE');
    if (!rec.status.serialReady)
      throw linkError(BRIDGE_NOT_READY, 503, undefined, 'BRIDGE_NOT_READY');

    const creditWindowBytes = Math.max(1, openOpts.creditWindowBytes ?? defaultCreditWindowBytes);
    const emitter = new EventEmitter();
    let destroyed = false;
    const session: ActiveSession = {
      state: 'opening',
      conn: rec.conn,
      sessionId: 0,
      pendingId: 0,
      creditWindowBytes,
      totalSent: 0,
      deviceWritten: 0,
      socketClosed: false,
      duplex: Object.assign(emitter, {
        write(data: Uint8Array, callback: (err?: Error | null) => void) {
          if (destroyed || session.socketClosed || session.state !== 'open') {
            callback(linkError(BRIDGE_DISCONNECTED, 502, undefined, 'BRIDGE_DISCONNECTED'));
            return;
          }
          if (data.length === 0 && session.queuedWrites.length === 0) {
            callback(null);
            return;
          }
          // Copy so caller buffer mutation while queued cannot alter unsent bytes.
          session.queuedWrites.push({
            data: Buffer.from(data),
            offset: 0,
            callback,
          });
          flushQueuedWrites(session);
        },
        destroy(err?: Error) {
          if (destroyed) return;
          destroyed = true;
          const failErr =
            err ?? linkError(BRIDGE_DISCONNECTED, 502, undefined, 'BRIDGE_DISCONNECTED');
          failPendingWrites(session, failErr);
          if (err) emitter.emit('error', err);
          emitter.emit('close');
        },
      }),
      queuedWrites: [],
    };
    sessions.set(deviceId, session);

    const busyDeadline = Date.now() + busyTimeoutMs;
    try {
      while (true) {
        if (signal?.aborted) throw abortProtocolError(signal);
        const id = nextSessionId(deviceId);
        session.pendingId = id;
        const sentAt = Date.now();
        if (!session.conn.sendText({ type: 'session', state: 'open', id })) {
          throw linkError(BRIDGE_DISCONNECTED, 502, undefined, 'BRIDGE_DISCONNECTED');
        }

        const {
          promise: ackPromise,
          resolve: resolveAck,
          reject: rejectAck,
        } = Promise.withResolvers<SessionAckMsg>();
        const onAckAbort = () => {
          clearTimeout(ackTimer);
          session.ackWaiter = undefined;
          session.conn.sendText({ type: 'session', state: 'closed', id });
          rejectAck(abortProtocolError(signal as AbortSignal));
        };
        const ackTimer = setTimeout(() => {
          signal?.removeEventListener('abort', onAckAbort);
          session.ackWaiter = undefined;
          session.conn.terminate();
          rejectAck(linkError(BRIDGE_NO_ACK, 502, undefined, 'BRIDGE_NO_ACK'));
        }, ackTimeoutMs);
        ackTimer.unref?.();
        signal?.addEventListener('abort', onAckAbort, { once: true });
        session.ackWaiter = {
          resolve: (msg) => {
            clearTimeout(ackTimer);
            signal?.removeEventListener('abort', onAckAbort);
            resolveAck(msg);
          },
          reject: (err) => {
            clearTimeout(ackTimer);
            signal?.removeEventListener('abort', onAckAbort);
            rejectAck(err);
          },
        };
        const ack = await ackPromise;

        logger('bridge')
          .debug`Bridge ${deviceId} session ${id} ack (${ack.state}) in ${Date.now() - sentAt} ms`;

        if (ack.state === 'open') {
          session.sessionId = id;
          session.state = 'open';
          break;
        }
        if (ack.state === 'closed') {
          throw linkError(BRIDGE_DISCONNECTED, 502, undefined, 'BRIDGE_DISCONNECTED');
        }
        // ack.state === 'busy'
        if (ack.reason === 'radio_update_mode') {
          throw linkError(BRIDGE_RADIO_UPDATE_MODE, 409, undefined, 'BRIDGE_RADIO_UPDATE_MODE');
        }
        if (
          ack.reason === 'stick_update' ||
          ack.reason === 'stick_replug_needed' ||
          ack.reason === 'radio_unconfirmed'
        ) {
          throw linkError(BRIDGE_IN_USE, 409, undefined, 'BRIDGE_IN_USE');
        }
        const remainingMs = busyDeadline - Date.now();
        if (remainingMs <= 0) {
          throw linkError(BRIDGE_BUSY, 503, undefined, 'BRIDGE_BUSY');
        }
        const {
          promise: waitPromise,
          resolve: resolveWait,
          reject: rejectWait,
        } = Promise.withResolvers<void>();
        const delay = Math.min(busyPollMs, remainingMs);
        const onWaitAbort = () => {
          clearTimeout(waitTimer);
          session.busyWake = undefined;
          rejectWait(abortProtocolError(signal as AbortSignal));
        };
        const waitTimer = setTimeout(() => {
          signal?.removeEventListener('abort', onWaitAbort);
          session.busyWake = undefined;
          resolveWait();
        }, delay);
        waitTimer.unref?.();
        signal?.addEventListener('abort', onWaitAbort, { once: true });
        session.busyWake = (err?: Error) => {
          clearTimeout(waitTimer);
          signal?.removeEventListener('abort', onWaitAbort);
          session.busyWake = undefined;
          if (err) rejectWait(err);
          else resolveWait();
        };
        await waitPromise;
      }
    } catch (err) {
      if (sessions.get(deviceId) === session) sessions.delete(deviceId);
      throw err;
    }

    const closeFn = async (): Promise<void> => {
      if (session.socketClosed || links.get(deviceId)?.conn !== session.conn) {
        if (sessions.get(deviceId) === session) sessions.delete(deviceId);
        return;
      }
      session.state = 'closing';
      const sent = session.conn.sendText({
        type: 'session',
        state: 'closed',
        id: session.sessionId,
      });
      if (!sent) {
        if (sessions.get(deviceId) === session) sessions.delete(deviceId);
        return;
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          session.closeWaiter = undefined;
          if (sessions.get(deviceId) === session) sessions.delete(deviceId);
          session.conn.terminate();
          resolve();
        }, closeTimeoutMs);
        timer.unref?.();
        session.closeWaiter = () => {
          clearTimeout(timer);
          session.closeWaiter = undefined;
          if (sessions.get(deviceId) === session) sessions.delete(deviceId);
          resolve();
        };
      });
    };

    return byteStreamOf(session.duplex, closeFn);
  }

  function onlineCount(): number {
    return links.size;
  }

  function onlineIds(): string[] {
    return [...links.keys()];
  }

  return {
    attach,
    detach,
    connectionOf,
    isOnline,
    isReady,
    hasActiveSession,
    statusOf,
    updateHello,
    updateStatus,
    markSerialUnavailable,
    clearClaimCodeHash,
    setAdminInFlight,
    isBridgeAdminInFlight,
    setStickUpdate,
    isInStartupGrace,
    onReady,
    sendControl,
    nextSessionId,
    open,
    adminCall,
    handleAdminResult,
    handleSessionAck,
    handleCredit,
    handleBinary,
    handleError,
    onlineCount,
    onlineIds,
  };
}

/** Builds an `AC-16` `BridgeDeviceInfo` view from a database row and optional live status. */
export function toBridgeDeviceInfo(
  row: BridgeDeviceRow,
  live: BridgeLiveStatus | null,
  active?: boolean,
): BridgeDeviceInfo {
  const hasWifi = live ? live.features.includes('wifi') : false;
  return {
    id: row.id,
    displayId: displayIdOf(row.id),
    name: row.name,
    state: bridgeStateOf(row),
    online: live !== null,
    serialReady: live ? live.serialReady : null,
    boardVariant: live?.boardVariant ?? row.board_variant ?? null,
    chipRev: live?.chipRev ?? null,
    keySource: live?.keySource ?? row.key_source ?? null,
    connectedSince: live?.connectedSince ?? null,
    lastSeenAt:
      live?.lastSeenAt ?? (row.last_seen_at ? new Date(row.last_seen_at).toISOString() : null),
    firmware: live?.firmware ?? row.firmware ?? null,
    link: live?.link ?? null,
    wifiRssi: live && hasWifi ? (live.wifiRssi ?? null) : null,
    uptimeS: live?.uptimeS ?? null,
    serialBaud: live?.serialBaud ?? null,
    counters: live?.counters ? { ...live.counters } : null,
    registeredBy: row.registered_by,
    registeredAt: new Date(row.registered_at).toISOString(),
    gatePhone: row.gate_phone,
    ...(active !== undefined && { active }),
    revokedAt: row.revoked_at ? new Date(row.revoked_at).toISOString() : null,
    radio: live?.radio ?? null,
    features: live ? [...live.features] : null,
    adminInFlight: live?.adminInFlight ?? null,
    stickUpdate: live?.stickUpdate ?? null,
  };
}
