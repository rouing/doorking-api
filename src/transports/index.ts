/**
 * @module src/transports
 *
 * One interface for reaching a gate, whatever the link: DKS Cloud SOAP sessions (src/gate-pull.ts) or the direct
 * Series-30 byte stream over TCP or RS-232 (src/transports/series30-stream.ts). Pulls return the same board files and
 * relay calls the same shapes either way, so the jobs above do not care which link a gate uses.
 */

import { packFullHttpBin, unpackFullHttpBin } from '../board-files.ts';
import type { DksCloudClient, SessionSeries30Params } from '../dks-cloud.ts';
import { httpError } from '../errors.ts';
import { checkRelays, controlRelays, LOCAL_SERIAL_ONLY, parseRelayStatus, pullFromGate, pushToGate, type PullKind } from '../gate-pull.ts';
import type { TransportsConfig } from '../config.ts';
import { isClientConnType, isDirectConnType, type BoardFiles, type BoardInfo, type ConnType, type SystemFamily } from '../types.ts';
import { openTcpStream, validateNetworkTarget, type LookupFn } from './tcp-stream.ts';
import { canonicalSerialDevice, openSerialStream, validateSerialTarget, type RealpathFn, type SerialPortLoader } from './serial-stream.ts';
import { DEFAULT_ALLOWED_PORTS, canonicalNetHost, defaultNetPortFor } from './link-target.ts';
import {
  getRelayCodes, pullResidentsImage, pullTransactionsImage, sendResidentsImage, series30VerifyIgnore, setRelayCodes,
  type ByteStream, type Series30Timing, type StreamFactory,
} from './series30-stream.ts';

export * from './series30-stream.ts';
export * from './link-target.ts';
export { validateNetworkTarget, openTcpStream, type NetworkTarget, type LookupFn } from './tcp-stream.ts';
export { canonicalSerialDevice, validateSerialTarget, openSerialStream, type SerialTarget } from './serial-stream.ts';
export { byteStreamOf, linkError, MAX_BUFFER_BYTES, type LinkError } from './node-stream.ts';

type RelayStatus = ReturnType<typeof parseRelayStatus>[number];
type OnStatus = (line: string) => void;
type SoapClient = Parameters<typeof pullFromGate>[0];

/** The gate fields a transport needs (a web Gate or a GateRecord with its login). */
export interface TransportGate {
  phoneNumber: string;
  systemFamily: SystemFamily;
  connType?: ConnType;
  masterCode?: string;
  user?: string;
  password?: string;
  dksPhone?: string;
  netHost?: string;
  netPort?: number;
  serialDevice?: string;
  serialBaud?: number;
}

/** Result of a transport push, including optional byte ranges overwritten on the wire to ignore during verifySend. */
export interface PushResult {
  status: string;
  verifyIgnore?: Record<string, Array<[number, number]>>;
}

/** A link to one gate. */
export interface GateTransport {
  readonly kind: 'soap' | 'tcp' | 'serial';
  /** Pulls resident files (`names.bin`/`phone.bin`/`cards.bin` or `data1812.bin`) or transactions (`rcv_out.bin`). */
  pull(what: PullKind, request: SessionSeries30Params, options?: { onStatus?: OnStatus; transactionBytes?: string }): Promise<{ files: BoardFiles; boardInfo?: BoardInfo }>;
  /** Sends resident files (and, for DKS Cloud incremental sends, their change maps). */
  push(request: SessionSeries30Params, options: { files: BoardFiles; maps?: Record<string, Buffer>; onStatus?: OnStatus; oldSendStamp?: string }): Promise<PushResult>;
  checkRelays(): Promise<RelayStatus[]>;
  controlRelays(desired: Record<number, boolean>, options?: { knownCurrent?: RelayStatus[]; verifyAfter?: boolean }):
    Promise<{ before: RelayStatus[]; settings: string; reply: string; after: RelayStatus[] }>;
}

/** Test seams: replace how direct links are opened (and shrink the protocol timers). */
export interface TransportHooks {
  openStream?: (gate: TransportGate) => Promise<ByteStream>;
  timing?: Partial<Series30Timing>;
  lookup?: LookupFn;
  realpath?: RealpathFn;
  serialLoader?: SerialPortLoader;
  /** process.platform for the serial COM / tty rules. */
  platform?: NodeJS.Platform;
  /** Reads a persisted base board file (e.g. `data1812.bin` for 1812 expansion relay counts). */
  readBaseFile?: (phone: string, name: string) => Promise<Buffer | null>;
}

/** What createGateTransport needs from the server. */
export interface TransportDeps {
  transports?: TransportsConfig;
  client: () => SoapClient | Pick<DksCloudClient, 'getRelays' | 'setRelays'>;
  hooks?: TransportHooks;
  /** Reads a persisted base board file (e.g. `data1812.bin` for 1812 expansion relay counts). */
  readBaseFile?: (phone: string, name: string) => Promise<Buffer | null>;
}

const DISABLED: TransportsConfig = {
  network: { enabled: false, allowPrivateIps: false, allowedCidrs: [], allowedPorts: [...DEFAULT_ALLOWED_PORTS] },
  serial: { enabled: false, allowedDevices: [] },
};

/**
 * The phone number DKS Cloud knows the gate by: dksPhone when set (two panels sharing one System ID), else its key.
 *
 * @param gate - The gate.
 * @returns The 10-digit System Phone.
 */
export const wirePhoneOf = (gate: Pick<TransportGate, 'phoneNumber' | 'dksPhone'>): string => gate.dksPhone || gate.phoneNumber;

/**
 * The key gate connections are serialized on: the DKS login (DKS Cloud refuses a second session on it), the canonical
 * TCP host:port (canonicalNetHost), or the canonical serial device (symlinks resolved). Empty when the gate has no
 * login or target.
 *
 * @param gate - Connection type and target (user or dksUser = the DKS login).
 * @param [platform] - process.platform (tests pass another).
 * @returns The lock key.
 */
export function lockKeyOf(gate: { connType?: ConnType; systemFamily?: SystemFamily; phoneNumber?: string; netHost?: string; netPort?: number; serialDevice?: string; user?: string; dksUser?: string } | null | undefined,
  platform: NodeJS.Platform = process.platform): string {
  if (!gate) return '';
  if (isClientConnType(gate.connType)) return `local-serial:${gate.phoneNumber || ''}`;
  if (gate.connType === 'network_tcp') {
    const host = canonicalNetHost(gate.netHost);
    return host ? `tcp:${host}:${gate.netPort ?? defaultNetPortFor(gate.systemFamily ?? 'series30')}` : '';
  }
  if (gate.connType === 'rs232') {
    const device = canonicalSerialDevice(gate.serialDevice, platform);
    return device ? `serial:${device}` : '';
  }
  const account = String(gate.user ?? gate.dksUser ?? '').trim().toLowerCase();
  return account ? `dks:${account}` : '';
}

/**
 * Checks a direct gate's target against the server's transports settings (no connection is made).
 *
 * @param gate - A network_tcp or rs232 gate.
 * @param [transports] - The server's transports settings (all off when missing).
 * @param [hooks] - Test seams.
 * @throws 400/403 when the target is not allowed.
 */
export async function validateGateTarget(gate: TransportGate, transports: TransportsConfig = DISABLED, hooks: TransportHooks = {}): Promise<void> {
  if (gate.connType === 'network_tcp') await validateNetworkTarget(gate.netHost ?? '', gate.netPort ?? defaultNetPortFor(gate.systemFamily), transports.network, hooks.lookup);
  else if (gate.connType === 'rs232') await validateSerialTarget(gate.serialDevice ?? '', gate.serialBaud, transports.serial, hooks.realpath, hooks.platform);
}

/** DKS Cloud: the existing SOAP session calls, sent with the gate's System Phone. */
class SoapGateTransport implements GateTransport {
  readonly kind = 'soap' as const;
  private readonly gate: TransportGate;
  private readonly client: () => SoapClient;
  constructor(gate: TransportGate, client: () => SoapClient) {
    this.gate = { ...gate, phoneNumber: wirePhoneOf(gate) };
    this.client = client;
  }
  async pull(what: PullKind, request: SessionSeries30Params, options: { onStatus?: OnStatus; transactionBytes?: string } = {}) {
    const { files } = await pullFromGate(this.client(), what, request, { ...options, connType: this.gate.connType });
    return { files };
  }
  async push(request: SessionSeries30Params, options: { files: BoardFiles; maps?: Record<string, Buffer>; onStatus?: OnStatus; oldSendStamp?: string }) {
    const { status } = await pushToGate(this.client(), request, { ...options, connType: this.gate.connType });
    return { status };
  }
  checkRelays() {
    return checkRelays(this.client(), this.gate);
  }
  controlRelays(desired: Record<number, boolean>, options: { knownCurrent?: RelayStatus[]; verifyAfter?: boolean } = {}) {
    return controlRelays(this.client(), this.gate, desired, options);
  }
}

/** Network or RS-232: the Series-30 byte stream from this server. */
class DirectGateTransport implements GateTransport {
  readonly kind: 'tcp' | 'serial';
  private readonly gate: TransportGate;
  private readonly transports: TransportsConfig;
  private readonly hooks: TransportHooks;
  constructor(gate: TransportGate, transports: TransportsConfig, hooks: TransportHooks) {
    this.kind = gate.connType === 'rs232' ? 'serial' : 'tcp';
    this.gate = gate;
    this.transports = transports;
    this.hooks = hooks;
  }
  /** Validates the target once per operation (one DNS lookup) and opens a fresh link per connection attempt. */
  private async connector(): Promise<StreamFactory> {
    if (this.hooks.openStream) {
      const open = this.hooks.openStream;
      return () => open(this.gate);
    }
    if (this.kind === 'tcp') {
      const target = await validateNetworkTarget(this.gate.netHost ?? '', this.gate.netPort ?? defaultNetPortFor(this.gate.systemFamily), this.transports.network, this.hooks.lookup);
      return () => openTcpStream(target);
    }
    const target = await validateSerialTarget(this.gate.serialDevice ?? '', this.gate.serialBaud, this.transports.serial, this.hooks.realpath, this.hooks.platform);
    return () => openSerialStream(target, this.hooks.serialLoader);
  }
  private masterCode(): string {
    const code = String(this.gate.masterCode ?? '');
    if (!/^\d{4}$/.test(code)) throw httpError('This gate has no 4-digit master code. A gate admin can set it in System Settings → Gate login.', 409);
    return code;
  }
  async pull(what: PullKind, _request: SessionSeries30Params, { onStatus }: { onStatus?: OnStatus } = {}) {
    const masterCode = this.masterCode();
    const connect = await this.connector();
    const options = { masterCode, onStatus, timing: this.hooks.timing };
    if (what === 'transactions') return { files: { 'rcv_out.bin': Buffer.from(await pullTransactionsImage(connect, options)) } };
    return { files: unpackFullHttpBin(Buffer.from(await pullResidentsImage(connect, options))) as Record<string, Buffer> };
  }
  async push(_request: SessionSeries30Params, { files, onStatus }: { files: BoardFiles; onStatus?: OnStatus }): Promise<PushResult> {
    const masterCode = this.masterCode();
    for (const name of ['names.bin', 'phone.bin', 'cards.bin']) if (!Buffer.isBuffer(files[name])) throw new Error(`A send needs ${name}`);
    const image = packFullHttpBin(files as { 'names.bin': Buffer; 'phone.bin': Buffer; 'cards.bin': Buffer });
    const result = await sendResidentsImage(await this.connector(), new Uint8Array(image), { masterCode, onStatus, timing: this.hooks.timing });
    return {
      status: result.outcome === 'resumed' ? 'Complete (already on the gate)' : 'Complete',
      verifyIgnore: series30VerifyIgnore(result.firmware),
    };
  }
  async checkRelays() {
    return parseRelayStatus(await getRelayCodes(await this.connector(), { timing: this.hooks.timing }));
  }
  async controlRelays(desired: Record<number, boolean>, { knownCurrent, verifyAfter = true }: { knownCurrent?: RelayStatus[]; verifyAfter?: boolean } = {}) {
    const connect = await this.connector();
    const timing = { timing: this.hooks.timing };
    const before = knownCurrent ? knownCurrent.map((relay) => ({ ...relay })) : parseRelayStatus(await getRelayCodes(connect, timing));
    const current = before.map((relay) => relay.code).join('');
    const wanted = before.map((relay) => (relay.relay in desired ? (desired[relay.relay] ? '1' : '0') : relay.code)).join('');
    const { command, codes } = await setRelayCodes(connect, current, wanted, timing);
    const after = verifyAfter ? parseRelayStatus(await getRelayCodes(connect, timing)) : parseRelayStatus(wanted);
    return { before, settings: command + codes, reply: 'O', after };
  }
}

/**
 * The link to use for a gate.
 *
 * @param gate - The gate (connection type, target, login, master code).
 * @param deps - Server transports settings, the DKS Cloud client, test hooks.
 * @returns The gate's transport.
 */
export function createGateTransport(gate: TransportGate, deps: TransportDeps): GateTransport {
  if (gate.systemFamily === 'series1812') {
    throw httpError('DoorKing 1812 gate transport is not implemented yet.', 501);
  }
  if (isClientConnType(gate.connType)) throw httpError(LOCAL_SERIAL_ONLY, 409);
  if (isDirectConnType(gate.connType)) return new DirectGateTransport(gate, deps.transports ?? DISABLED, deps.hooks ?? {});
  return new SoapGateTransport(gate, deps.client as () => SoapClient);
}

/** IPv4 / IPv6 literals (with an optional port) and serial device paths, as they could appear in a low-level error. */
const LINK_TARGET_RE = /\[?\b(?:[0-9a-f]{0,4}:){2,}[0-9a-f]{0,4}\]?(?::\d+)?|\b(?:\d{1,3}\.){3}\d{1,3}(?::\d+)?\b|\/dev\/[\w./-]+|\bCOM\d+\b/gi;

/**
 * Removes IP addresses, host:port pairs and serial device paths from a message (job logs, history and non-admin
 * replies must not show a gate's direct-link target).
 *
 * @param message - Error text.
 * @returns The text with targets replaced by "[gate address]".
 */
export const scrubLinkTargets = (message: string): string => String(message ?? '').replace(LINK_TARGET_RE, '[gate address]');

/** Client and configuration statuses passed through to the caller; anything else is a gate connection failure (502). */
const PASSED_STATUSES = new Set([400, 403, 409, 503]);

/**
 * The reply for a failed gate call: its own status when it is a client or configuration answer (400, 403, 409, 503),
 * else 502; gate admins also see the target detail of a direct-link error, everyone else a scrubbed message.
 *
 * @param err - The error.
 * @param [options] - admin: show the target detail.
 * @returns HTTP status and message.
 */
export function gateCallFailure(err: unknown, { admin = false }: { admin?: boolean } = {}): { status: number; error: string } {
  const { status, detail, message } = err as { status?: number; detail?: string; message?: string };
  const code = status !== undefined && PASSED_STATUSES.has(status) ? status : 502;
  const text = String(message ?? err);
  return { status: code, error: admin ? (detail ? `${text} (${detail})` : text) : scrubLinkTargets(text) };
}

/**
 * A failed relay call as a resident sees it on a direct-link gate: a fixed message per status, never the target.
 *
 * @param status - From gateCallFailure.
 * @param message - From gateCallFailure (kept for 409, which says why the gate is busy).
 * @returns The resident message.
 */
export function residentGateFailure(status: number, message: string): string {
  if (status === 409) return message;
  if (status === 403) return 'Direct gate connections are disabled for this gate on this server';
  if (status === 503) return 'The gate serial driver is not available on this server';
  if (status === 400) return 'The gate connection settings are not valid. Contact management.';
  return 'Could not reach the gate';
}
