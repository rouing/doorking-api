/**
 * @module src/transports/bridge-stream
 *
 * In-memory registry (`createBridgeLinks`) for live DoorKing ESP32-P4 Serial Bridge
 * connections, `SB-10` session open/close over `DuplexLike` + `byteStreamOf`,
 * `TC-1` timing, `TC-3` trigger scanner, and `SB-11` error text constants.
 */
import { EventEmitter } from 'node:events';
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
  type CreditMsg,
  type HelloMsg,
  type SessionAckMsg,
  type StatusMsg,
} from '../bridge-protocol.ts';
import { logger } from '../logging.ts';
import { byteStreamOf, linkError, type DuplexLike } from './node-stream.ts';
import {
  S30_GAP_LEN,
  S30_HEADER_LEN,
  S30_IMAGE_SIZE,
  S30_NAMES_LEN,
  S30_PHONE_LEN,
  type ByteStream,
  type Series30Timing,
} from './series30-stream.ts';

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
export const getBridgeTriggerMode = (): 'stream' | 'off' => BRIDGE_TRIGGER_MODE;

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
export const BRIDGE_OFFLINE = "The gate's bridge device is offline. Check its power and network cable; the gate can be reached again as soon as the bridge reconnects.";
export const BRIDGE_NOT_READY = "The gate's bridge device is online but its serial adapter is not ready. Check the radio stick on the bridge.";
export const BRIDGE_REVOKED = "This gate's bridge device was revoked. A gate admin can choose a replacement in System Settings → Gate login.";
export const BRIDGE_NONE = 'This gate has no bridge device. A gate admin can choose one in System Settings → Gate login.';
export const BRIDGE_DISCONNECTED = "The gate's bridge device disconnected.";
export const BRIDGE_NO_ACK = "The gate's bridge device did not answer.";
export const BRIDGE_SESSION_OPEN = "The gate's bridge device still has an earlier connection open. Try again in a moment.";
export const BRIDGE_LOST_DURING_SEND = 'The bridge device disconnected during the send, so the gate may hold a partly written directory. Pull residents as soon as the bridge is back online, then send again.';
export const BRIDGE_PULL_UNSAFE = "The gate's directory, as last read, contains a byte sequence that switches the gate's radio link into command mode, so it cannot be pulled over the bridge. Pull it on site over Web Serial.";
export const BRIDGE_OFFLINE_RESIDENT = 'The gate is offline right now. Try again later or use your entry code.';
export const BRIDGE_BUSY = 'The bridge is busy with a radio command. Try again in a moment.';
export const BRIDGE_IN_USE = "The gate's bridge is in use by a pull, send, relay call or update. Try again when it ends.";
export const BRIDGE_RADIO_COMMAND_MODE = "The bridge's radio may be in command mode, so the gate cannot be reached. A gate admin can use Recover radio in System Settings → Bridge.";
export const BRIDGE_RADIO_UPDATE_MODE = 'The radio stick answered as if it were in firmware update mode. Nothing more was sent. Unplug the stick and plug it back in without pressing KEY.';

export const BRIDGE_FAULT = (code: string): string => `The gate's bridge device reported a serial fault (${code}).`;
export const BRIDGE_IMAGE_UNSAFE = (section: 'header' | 'names' | 'phone' | 'cards'): string =>
  `This directory contains a byte sequence that switches the gate's radio link into command mode (in the ${section} section), so it cannot be sent over the bridge. Change the entry that contains it, or send on site over Web Serial.`;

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
}

export interface BridgeLinks {
  attach(deviceId: string, conn: BridgeConnectionHandle, initial?: Partial<BridgeLiveStatus>): void;
  detach(deviceId: string, conn?: BridgeConnectionHandle): boolean;
  connectionOf(deviceId: string): BridgeConnectionHandle | null;
  isOnline(deviceId: string): boolean;
  isReady(deviceId: string): boolean;
  statusOf(deviceId: string): BridgeLiveStatus | null;
  updateHello(deviceId: string, hello: HelloMsg, conn?: BridgeConnectionHandle): { becameReady: boolean };
  updateStatus(deviceId: string, status: StatusMsg, conn?: BridgeConnectionHandle): { becameReady: boolean; radioChangedToUnknown: boolean };
  markSerialUnavailable(deviceId: string, radioUnknown?: boolean): boolean;
  clearClaimCodeHash(deviceId: string): void;
  setAdminInFlight(deviceId: string, op: string | null): void;
  setStickUpdate(deviceId: string, stickUpdate: StickUpdateState | null): void;
  isInStartupGrace(): boolean;
  onReady(listener: (deviceId: string) => void): () => void;
  sendControl(deviceId: string, msg: Record<string, unknown>): boolean;
  nextSessionId(deviceId: string): number;
  open(deviceId: string, options?: BridgeOpenOptions): Promise<ByteStream>;
  handleSessionAck(deviceId: string, ack: SessionAckMsg, conn?: BridgeConnectionHandle): void;
  handleCredit(deviceId: string, credit: CreditMsg, conn?: BridgeConnectionHandle): void;
  handleBinary(deviceId: string, data: Uint8Array, conn?: BridgeConnectionHandle): boolean;
  handleError(deviceId: string, code: string, conn?: BridgeConnectionHandle): void;
  onlineCount(): number;
  onlineIds(): string[];
}

interface PendingWrite {
  threshold: number;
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
  pendingWrites: PendingWrite[];
  ackWaiter?: { resolve: (ack: SessionAckMsg) => void; reject: (err: Error) => void };
  busyWake?: (err?: Error) => void;
  closeWaiter?: () => void;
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
  const lastDetachedAt = new Map<string, number>();
  const sessions = new Map<string, ActiveSession>();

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

  function attach(deviceId: string, conn: BridgeConnectionHandle, initial: Partial<BridgeLiveStatus> = {}): void {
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
    const writes = session.pendingWrites.splice(0, session.pendingWrites.length);
    for (const w of writes) w.callback(err);
  }

  function detach(deviceId: string, conn?: BridgeConnectionHandle): boolean {
    const rec = links.get(deviceId);
    if (!rec) return false;
    if (conn && rec.conn !== conn) return false;
    rec.status.claimCodeHash = null;
    links.delete(deviceId);
    lastDetachedAt.set(deviceId, Date.now());

    const session = sessions.get(deviceId);
    if (session && (!conn || session.conn === conn)) {
      session.socketClosed = true;
      sessions.delete(deviceId);
      const err = linkError(BRIDGE_DISCONNECTED, 502);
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

  function statusOf(deviceId: string): BridgeLiveStatus | null {
    const rec = links.get(deviceId);
    if (!rec) return null;
    return {
      ...rec.status,
      features: [...rec.status.features],
      counters: rec.status.counters ? { ...rec.status.counters } : null,
    };
  }

  function updateHello(deviceId: string, hello: HelloMsg, conn?: BridgeConnectionHandle): { becameReady: boolean } {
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
    rec.status.claimCodeHash = hello.linked ? null : (hello.claimCodeHash ?? rec.status.claimCodeHash);
    if (!hello.features.includes('wifi')) {
      rec.status.wifiRssi = null;
    }
    rec.status.lastSeenAt = new Date().toISOString();

    const becameReady = !wasReady && hello.serialReady;
    if (becameReady) emitReady(deviceId);
    return { becameReady };
  }

  function updateStatus(deviceId: string, msg: StatusMsg, conn?: BridgeConnectionHandle): { becameReady: boolean; radioChangedToUnknown: boolean } {
    const rec = links.get(deviceId);
    if (!rec || (conn && rec.conn !== conn)) return { becameReady: false, radioChangedToUnknown: false };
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

  async function waitForReadyInGrace(deviceId: string): Promise<void> {
    if (isReady(deviceId)) return;
    await new Promise<void>((resolve, reject) => {
      let unsub = () => {};
      const timer = setTimeout(() => {
        unsub();
        if (!isOnline(deviceId)) reject(linkError(BRIDGE_OFFLINE, 503));
        else if (!isReady(deviceId)) reject(linkError(BRIDGE_NOT_READY, 503));
        else resolve();
      }, offlineWaitMs);
      timer.unref?.();
      unsub = onReady((readyId) => {
        if (readyId !== deviceId) return;
        clearTimeout(timer);
        unsub();
        resolve();
      });
    });
  }

  function handleSessionAck(deviceId: string, ack: SessionAckMsg, conn?: BridgeConnectionHandle): void {
    const session = sessions.get(deviceId);
    if (!session || (conn && session.conn !== conn)) return;
    if (session.state === 'opening' && ack.id === session.pendingId && session.ackWaiter) {
      const waiter = session.ackWaiter;
      session.ackWaiter = undefined;
      waiter.resolve(ack);
    } else if (session.state === 'closing' && ack.id === session.sessionId && ack.state === 'closed') {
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
    const remaining: PendingWrite[] = [];
    const ready: PendingWrite[] = [];
    for (const w of session.pendingWrites) {
      if (session.deviceWritten >= w.threshold) ready.push(w);
      else remaining.push(w);
    }
    session.pendingWrites = remaining;
    for (const w of ready) w.callback(null);
  }

  function handleBinary(deviceId: string, data: Uint8Array, conn?: BridgeConnectionHandle): boolean {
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
    const err = linkError(BRIDGE_FAULT(code), 502);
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
      throw linkError(BRIDGE_SESSION_OPEN, 502);
    }

    if (!isOnline(deviceId)) {
      if (inGrace(deviceId)) await waitForReadyInGrace(deviceId);
      else throw linkError(BRIDGE_OFFLINE, 503);
    } else if (!isReady(deviceId)) {
      const liveStatus = statusOf(deviceId);
      if (liveStatus?.radio === 'updating' || liveStatus?.radio === 'replug_needed') {
        throw linkError(BRIDGE_IN_USE, 409);
      }
      if (inGrace(deviceId)) await waitForReadyInGrace(deviceId);
      else throw linkError(BRIDGE_NOT_READY, 503);
    }

    const rec = links.get(deviceId);
    if (!rec) throw linkError(BRIDGE_OFFLINE, 503);
    if (!rec.status.serialReady) throw linkError(BRIDGE_NOT_READY, 503);

    const creditWindowBytes = openOpts.creditWindowBytes ?? defaultCreditWindowBytes;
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
            callback(linkError(BRIDGE_DISCONNECTED, 502));
            return;
          }
          for (let at = 0; at < data.length; at += BRIDGE_MAX_BINARY_BYTES) {
            const slice = data.subarray(at, Math.min(at + BRIDGE_MAX_BINARY_BYTES, data.length));
            const ok = session.conn.sendBinary(Buffer.from(slice.buffer, slice.byteOffset, slice.byteLength));
            if (!ok) {
              callback(linkError(BRIDGE_DISCONNECTED, 502));
              return;
            }
            session.totalSent += slice.length;
          }
          if (session.totalSent - session.deviceWritten <= session.creditWindowBytes) {
            callback(null);
          } else {
            session.pendingWrites.push({
              threshold: session.totalSent - session.creditWindowBytes,
              callback,
            });
          }
        },
        destroy(err?: Error) {
          if (destroyed) return;
          destroyed = true;
          const failErr = err ?? linkError(BRIDGE_DISCONNECTED, 502);
          failPendingWrites(session, failErr);
          if (err) emitter.emit('error', err);
          emitter.emit('close');
        },
      }),
      pendingWrites: [],
    };
    sessions.set(deviceId, session);

    const busyDeadline = Date.now() + busyTimeoutMs;
    try {
      while (true) {
        const id = nextSessionId(deviceId);
        session.pendingId = id;
        const sentAt = Date.now();
        if (!session.conn.sendText({ type: 'session', state: 'open', id })) {
          throw linkError(BRIDGE_DISCONNECTED, 502);
        }

        const ack = await new Promise<SessionAckMsg>((resolve, reject) => {
          const timer = setTimeout(() => {
            session.ackWaiter = undefined;
            session.conn.terminate();
            reject(linkError(BRIDGE_NO_ACK, 502));
          }, ackTimeoutMs);
          timer.unref?.();
          session.ackWaiter = {
            resolve: (msg) => { clearTimeout(timer); resolve(msg); },
            reject: (err) => { clearTimeout(timer); reject(err); },
          };
        });

        logger('bridge').debug`Bridge ${deviceId} session ${id} ack (${ack.state}) in ${Date.now() - sentAt} ms`;

        if (ack.state === 'open') {
          session.sessionId = id;
          session.state = 'open';
          break;
        }
        if (ack.state === 'closed') {
          throw linkError(BRIDGE_DISCONNECTED, 502);
        }
        // ack.state === 'busy'
        if (ack.reason === 'radio_update_mode') {
          throw linkError(BRIDGE_RADIO_UPDATE_MODE, 409);
        }
        if (ack.reason === 'stick_update' || ack.reason === 'stick_replug_needed' || ack.reason === 'radio_unconfirmed') {
          throw linkError(BRIDGE_IN_USE, 409);
        }
        const remainingMs = busyDeadline - Date.now();
        if (remainingMs <= 0) {
          throw linkError(BRIDGE_BUSY, 503);
        }
        await new Promise<void>((resolve, reject) => {
          const delay = Math.min(busyPollMs, remainingMs);
          const timer = setTimeout(() => {
            session.busyWake = undefined;
            resolve();
          }, delay);
          timer.unref?.();
          session.busyWake = (err?: Error) => {
            clearTimeout(timer);
            session.busyWake = undefined;
            if (err) reject(err); else resolve();
          };
        });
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
      const sent = session.conn.sendText({ type: 'session', state: 'closed', id: session.sessionId });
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
    statusOf,
    updateHello,
    updateStatus,
    markSerialUnavailable,
    clearClaimCodeHash,
    setAdminInFlight,
    setStickUpdate,
    isInStartupGrace,
    onReady,
    sendControl,
    nextSessionId,
    open,
    handleSessionAck,
    handleCredit,
    handleBinary,
    handleError,
    onlineCount,
    onlineIds,
  };
}

/** Builds an `AC-16` `BridgeDeviceInfo` view from a database row and optional live status. */
export function toBridgeDeviceInfo(row: BridgeDeviceRow, live: BridgeLiveStatus | null, active?: boolean): BridgeDeviceInfo {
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
    lastSeenAt: live?.lastSeenAt ?? (row.last_seen_at ? new Date(row.last_seen_at).toISOString() : null),
    firmware: live?.firmware ?? row.firmware ?? null,
    link: live?.link ?? null,
    wifiRssi: live && hasWifi ? (live.wifiRssi ?? null) : null,
    uptimeS: live?.uptimeS ?? null,
    serialBaud: live?.serialBaud ?? null,
    counters: live?.counters ? { ...live.counters } : null,
    registeredBy: row.registered_by,
    registeredAt: new Date(row.registered_at).toISOString(),
    gatePhone: row.gate_phone ?? null,
    ...(active !== undefined && { active }),
    revokedAt: row.revoked_at ? new Date(row.revoked_at).toISOString() : null,
    radio: live?.radio ?? null,
    features: live ? [...live.features] : null,
    adminInFlight: live?.adminInFlight ?? null,
    stickUpdate: live?.stickUpdate ?? null,
  };
}
