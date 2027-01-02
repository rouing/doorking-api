/**
 * @module src/transports
 *
 * One interface for reaching a gate, whatever the link: DKS Cloud SOAP sessions (src/gate-pull.ts) or the direct
 * Series-30 byte stream over TCP or RS-232 (@rouing/doorking-protocol). Pulls return the same board files and
 * relay calls the same shapes either way, so the jobs above do not care which link a gate uses.
 */

import { BRIDGES_OFF } from '../bridge-devices.ts';
import {
  DATA1812_FILE,
  maxRelaysFromData1812,
  SERIES1812_IMAGE_SIZE,
  SERIES1812_MAX_RELAYS,
} from '../board-1812.ts';
import {
  BLOCK_SIZE,
  FULLHTTP_NAMES_LEN,
  NAMES_10_LENGTH,
  namesFromWire,
  namesLayout,
  packFullHttpBin,
  STAMP1_OFFSET,
  STAMP2_OFFSET,
  STAMPS_END,
  unpackFullHttpBin,
} from '../board-files.ts';
import type { CloudOperationRecord } from '../cloud-operations.ts';
import type { Store } from '../db.ts';
import type { DksCloudClient } from '../dks-cloud.ts';
import { httpError, liveRelaysError } from '../errors.ts';
import {
  assert1812WritesEnabled,
  buildSession1812Request,
  capabilitiesFor,
  checkRelays,
  checkRelays1812,
  controlRelays,
  controlRelays1812,
  liveRelaysUnsupportedMessage,
  LOCAL_SERIAL_ONLY,
  NON_IP_DKS_CONN_TYPES,
  parseRelayStatus,
  pullFromGate,
  pullFromGate1812,
  pushToGate,
  pushToGate1812,
  SERIES1812_CONN_TYPES,
  type PullKind,
  type SessionParams,
  type StartSession,
} from '../gate-pull.ts';
import type { TransportsConfig } from '../config.ts';
import {
  isClientConnType,
  isDirectConnType,
  type AreaCodeMode,
  type BoardFiles,
  type BoardInfo,
  type ConnType,
  type DormantNote,
  type SystemFamily,
} from '../types.ts';
import type {
  DkCloudTransportDeps,
  TransportPlanSendContext,
  TransportSendPlan,
} from './dk-cloud.ts';
import { openTcpStream, validateNetworkTarget, type LookupFn } from './tcp-stream.ts';
import {
  canonicalSerialDevice,
  openSerialStream,
  validateSerialTarget,
  type RealpathFn,
  type SerialPortLoader,
} from './serial-stream.ts';
import { DEFAULT_ALLOWED_PORTS, canonicalNetHost, defaultNetPortFor } from './link-target.ts';
import {
  linkError,
  requireGateMasterCode,
  scrubLinkTargets,
  type LinkErrorCode,
} from './node-stream.ts';
import {
  BRIDGE_IMAGE_UNSAFE,
  BRIDGE_LOST_DURING_SEND,
  BRIDGE_NONE,
  BRIDGE_OFFLINE,
  BRIDGE_OFFLINE_RESIDENT,
  SERIAL_BRIDGE_TIMING,
  scanBridgeImageForTrigger,
  type BridgeLinks,
} from './bridge-stream.ts';
import {
  getRelayCodes,
  pullResidentsImage,
  pullTransactionsImage,
  sendResidentsImage,
  series30VerifyIgnore,
  setRelayCodes,
  type ByteStream,
  type Series30Timing,
  type StreamFactory,
} from '@rouing/doorking-protocol/series30';
import {
  pullResidents1812,
  pullTransactions1812,
  sendResidents1812,
  series1812VerifyIgnore,
  type Series1812Timing,
} from '@rouing/doorking-protocol/series1812';
import {
  checkRelays1812Direct,
  controlRelays1812Direct,
  type Series1812RelayTiming,
} from './series1812-relays.ts';

export * from '@rouing/doorking-protocol/series30';
export * from './link-target.ts';
export {
  validateNetworkTarget,
  openTcpStream,
  type NetworkTarget,
  type LookupFn,
} from './tcp-stream.ts';
export {
  canonicalSerialDevice,
  validateSerialTarget,
  openSerialStream,
  type SerialTarget,
} from './serial-stream.ts';
export {
  byteStreamOf,
  linkError,
  MAX_BUFFER_BYTES,
  requireGateMasterCode,
  scrubLinkTargets,
  type LinkError,
  type LinkErrorCode,
} from './node-stream.ts';
export * from './bridge-stream.ts';
export {
  DkCloudOperationError,
  DkCloudOverlayTransport,
  classifyPulledBoard,
  createDkCloudOverlayTransport,
  formatBoardDiffSummary,
  formatFenceRetryTime,
  isAllowedJobErrorCode,
  isConnectionFailure,
  recoverCloudOperation,
  sanitizeConflicts,
  settleCloudVerification,
  UNKNOWN_OUTCOME_ADVICE,
  type CloudSendMeta,
  type DecodeWorkingFn,
  type DkCloudTransportDeps,
  type PrepareSendFn,
  type PreparedSendFiles,
  type PulledBoardMatch,
  type RecoverCloudOperationInput,
  type SettleCloudVerificationInput,
  type SettleCloudVerificationResult,
  type TransportPlanSendContext,
  type TransportSendPlan,
} from './dk-cloud.ts';

type RelayStatus = ReturnType<typeof parseRelayStatus>[number];
type OnStatus = (line: string) => void;
type SoapClient = Parameters<typeof pullFromGate>[0];
type Soap1812Client = Parameters<typeof pullFromGate1812>[0];

/** The gate fields a transport needs (a web Gate or a GateRecord with its login). */
export interface TransportGate {
  phoneNumber: string;
  systemFamily: SystemFamily;
  connType?: ConnType | 'serial_bridge';
  masterCode?: string;
  user?: string;
  password?: string;
  dksPhone?: string;
  dkCloudEnabled?: boolean;
  dkCloudEntrySystemId?: string;
  netHost?: string;
  netPort?: number;
  serialDevice?: string;
  serialBaud?: number;
  bridgeDevice?: string;
}

/** Result of a transport push, including optional byte ranges overwritten on the wire to ignore during verifySend. */
export interface PushResult {
  status: string;
  verifyIgnore?: Record<string, Array<[number, number]>>;
  boardInfo?: BoardInfo;
  operationId?: string;
  cloudOperation?: CloudOperationRecord;
  /** Set when transmit ended failed/ambiguous/timed out after DoorKing accepted the send, so auto-check runs and reports it on mismatch or pull failure. */
  transmitWarning?: string;
  /** True when DoorKing's SessionLog explicitly ended with `Failure (Connection)`. */
  transmitConnectionFailed?: boolean;
  /** True when DoorKing ended a matched terminal row and the sidecar released the account. */
  transmitTerminalRowEnded?: boolean;
}

/** The download stamps a direct send expects the board to report (read from the base `names.bin`); null skips the check. */
export type ExpectedStamps = { stamp1: number; stamp2: number } | null;

/** What a push sends, and the out-of-band protection values of the send. */
export interface PushOptions {
  files: BoardFiles;
  maps?: Record<string, Buffer>;
  onStatus?: OnStatus;
  /** Attempt-scoped sink for operational/dormancy notes, invoked before any post-preflight throw. */
  onNotes?: (notes: DormantNote[]) => void;
  /** DKS Cloud: the OldSendStamp of the base copy (used on DKS Cellular and IM Server Modem while deps.sendOldStamp is on). */
  oldSendStamp?: string;
  /** Direct links: the stamps the board must still report before anything is written. */
  expectedStamps?: ExpectedStamps;
  signal?: AbortSignal;
  /** DK Cloud overlay send options. */
  forceOverwrite?: boolean;
  actor?: string;
  jobOrigin?: string;
  confirmOwner?: () => Promise<void>;
  plan?: TransportSendPlan;
  /** Atomically transitions a prior `transmit_unknown` op to `verify_mismatch` inside the preflight TX. */
  settleUnknownOperation?: {
    operationId: string;
    errorCode?: string | null;
    errorDetail?: Record<string, unknown> | null;
  };
  /** Invoked inside a transport's write-boundary transaction (e.g. DK Cloud `beginApplying`) to mark masked Tracker relays with `attemptId`. */
  markTrackerZeroSent?: (tx: Store, attemptId: string) => Promise<void>;
  /** Invoked inside a transport's zero-write settlement transaction (`settleZeroWrite`) to retire `zeroSentN === attemptId`. */
  retireTrackerZeroSent?: (tx: Store, attemptId: string) => Promise<void>;
}

/** A link to one gate. */
export interface GateTransport {
  readonly kind: 'soap' | 'tcp' | 'serial' | 'bridge';
  /** Pulls resident files (`names.bin`/`phone.bin`/`cards.bin` or `data1812.bin`) or transactions (`rcv_out.bin`). */
  pull(
    what: PullKind,
    request: SessionParams,
    options?: { onStatus?: OnStatus; transactionBytes?: string; signal?: AbortSignal },
  ): Promise<{ files: BoardFiles; boardInfo?: BoardInfo }>;
  /** Optional transport-specific send planner (used by SOAP non-IP shaping and DK Cloud overlay). */
  planSend?(ctx: TransportPlanSendContext): Promise<TransportSendPlan>;
  /** Sends resident files (and, for DKS Cloud incremental sends, their change maps). */
  push(request: SessionParams, options: PushOptions): Promise<PushResult>;
  checkRelays(options?: { signal?: AbortSignal }): Promise<RelayStatus[]>;
  controlRelays(
    desired: Record<number, boolean>,
    options?: {
      knownCurrent?: RelayStatus[];
      verifyAfter?: boolean;
      beforeOpenDispatch?: () => void;
      signal?: AbortSignal;
    },
  ): Promise<{ before: RelayStatus[]; settings: string; reply: string; after: RelayStatus[] }>;
}

/** Test seams: replace how direct links are opened (and shrink the protocol timers). */
export interface TransportHooks {
  openStream?: (gate: TransportGate, signal?: AbortSignal) => Promise<ByteStream>;
  timing?: Partial<Series30Timing>;
  series1812Timing?: Partial<Series1812Timing>;
  series1812RelayTiming?: Partial<Series1812RelayTiming>;
  lookup?: LookupFn;
  realpath?: RealpathFn;
  serialLoader?: SerialPortLoader;
  /** process.platform for the serial COM / tty rules. */
  platform?: NodeJS.Platform;
}

/** What createGateTransport needs from the server. */
export interface TransportDeps {
  transports?: TransportsConfig;
  client: () => SoapClient | Soap1812Client | Pick<DksCloudClient, 'getRelays' | 'setRelays'>;
  hooks?: TransportHooks;
  /** The firmware bytes a direct link accepts, set by the family's transport factory (absent = the stream's default). */
  firmwareRange?: readonly [number, number];
  /** Opens a DKS Cloud session, set by the family's transport factory (absent = StartSessionSeries30). */
  startSession?: StartSession;
  /** DKS Cloud: send OldSendStamp and write new download stamps (config dks.sendOldStamp; absent = on). */
  sendOldStamp?: boolean;
  /** DKS Cloud & direct 1812: allow flash writes (config dks.enable1812Writes; absent = false, fail-closed). */
  enable1812Writes?: boolean;
  /** Reads a base board file (e.g. `data1812.bin`) for expansion relay count (`0x17C2`). */
  readBaseFile?: (phone: string, name: string) => Promise<Buffer | null>;
  /** Live ESP32-P4 Serial Bridge connection registry. */
  bridges?: BridgeLinks;
  /** Configured Serial Bridge timing overrides (`config.transports.bridge.timing`). */
  bridgeTiming?: Partial<Series30Timing>;
  /** DK Cloud web sidecar dependencies for composed Series 30 SOAP-overlay sends. */
  dkCloud?: DkCloudTransportDeps;
}

const DISABLED: TransportsConfig = {
  network: {
    enabled: false,
    allowPrivateIps: false,
    allowedCidrs: [],
    allowedPorts: [...DEFAULT_ALLOWED_PORTS],
  },
  serial: { enabled: false, allowedDevices: [] },
  bridge: { enabled: false, timing: {}, creditWindowBytes: 2048, radioQueries: false },
};

/**
 * The phone number DKS Cloud knows the gate by: dksPhone when set (two panels sharing one System ID), else its key.
 *
 * @param gate - The gate.
 * @returns The 10-digit System Phone.
 */
export const wirePhoneOf = (gate: Pick<TransportGate, 'phoneNumber' | 'dksPhone'>): string =>
  gate.dksPhone || gate.phoneNumber;

/**
 * The key gate connections are serialized on: the DKS login (DKS Cloud refuses a second session on it), the canonical
 * TCP host:port (canonicalNetHost), or the canonical serial device (symlinks resolved). Empty when the gate has no
 * login or target.
 *
 * @param gate - Connection type and target (user or dksUser = the DKS login).
 * @param [platform] - process.platform (tests pass another).
 * @returns The lock key.
 */
export function lockKeyOf(
  gate:
    | {
        connType?: ConnType | 'serial_bridge';
        systemFamily?: SystemFamily;
        phoneNumber?: string;
        netHost?: string;
        netPort?: number;
        serialDevice?: string;
        bridgeDevice?: string;
        user?: string;
        dksUser?: string;
      }
    | null
    | undefined,
  platform: NodeJS.Platform = process.platform,
): string {
  if (!gate) return '';
  if (isClientConnType(gate.connType)) return `local-serial:${gate.phoneNumber || ''}`;
  if (gate.connType === 'serial_bridge')
    return gate.bridgeDevice ? `bridge:${gate.bridgeDevice}` : '';
  if (gate.connType === 'network_tcp') {
    const host = canonicalNetHost(gate.netHost);
    if (!host) return '';
    if (gate.netPort !== undefined) return `tcp:${host}:${gate.netPort}`;
    if (!gate.systemFamily)
      throw new Error('network_tcp lock key requires netPort or systemFamily');
    return `tcp:${host}:${defaultNetPortFor(gate.systemFamily)}`;
  }
  if (gate.connType === 'rs232') {
    const device = canonicalSerialDevice(gate.serialDevice, platform);
    return device ? `serial:${device}` : '';
  }
  const account = String(gate.user ?? gate.dksUser ?? '')
    .trim()
    .toLowerCase();
  return account ? `dks:${account}` : '';
}

/**
 * Checks a direct gate's target against the server's transports settings (no connection is made).
 *
 * @param gate - A network_tcp, rs232 or serial_bridge gate.
 * @param [transports] - The server's transports settings (all off when missing).
 * @param [hooks] - Test seams.
 * @throws 400/403 when the target is not allowed.
 */
export async function validateGateTarget(
  gate: TransportGate,
  transports: TransportsConfig = DISABLED,
  hooks: TransportHooks = {},
): Promise<void> {
  if (gate.connType === 'network_tcp')
    await validateNetworkTarget(
      gate.netHost ?? '',
      gate.netPort ?? defaultNetPortFor(gate.systemFamily),
      transports.network,
      hooks.lookup,
    );
  else if (gate.connType === 'rs232')
    await validateSerialTarget(
      gate.serialDevice ?? '',
      gate.serialBaud,
      transports.serial,
      hooks.realpath,
      hooks.platform,
    );
  else if (gate.connType === 'serial_bridge' && !transports.bridge.enabled)
    throw httpError(BRIDGES_OFF, 403, 'BRIDGES_OFF');
}

/**
 * The send shape of a names.bin on a non-IP DKS Cloud link: a 64,000-byte working copy in 10-area-code mode loses
 * [0xC00, 0xF80), and is refused (409) when that range holds data; a 64,000-byte base is cut the same way, for the
 * change map only, when it reads as 10-area-code mode, and never refused. Other files, 63,104-byte files and
 * 255-mode copies are left as they are.
 */
export function namesForNonIpSend(
  name: string,
  bytes: Buffer,
  copy: 'base' | 'working',
  mode: AreaCodeMode | null,
): Buffer {
  if (name !== 'names.bin' || bytes.length !== FULLHTTP_NAMES_LEN) return bytes;
  if (copy === 'base')
    return namesLayout(bytes, mode).areaCodeMode === 10
      ? namesFromWire(bytes, NAMES_10_LENGTH)
      : bytes;
  if (mode !== 10) return bytes;
  const cut = namesFromWire(bytes, NAMES_10_LENGTH);
  if (cut.length !== NAMES_10_LENGTH) {
    throw httpError(
      'The working copy holds names.bin data that a 10-area-code send over DKS Cloud cannot carry. Pull residents first.',
      409,
    );
  }
  return cut;
}

/** DKS Cloud: the existing SOAP session calls, sent with the gate's System Phone. */
class SoapGateTransport implements GateTransport {
  readonly kind = 'soap' as const;
  private readonly gate: TransportGate;
  private readonly client: () => SoapClient;
  private readonly startSession?: StartSession;
  private readonly sendOldStamp: boolean;
  constructor(
    gate: TransportGate,
    client: () => SoapClient,
    startSession?: StartSession,
    sendOldStamp = true,
  ) {
    this.gate = { ...gate, phoneNumber: wirePhoneOf(gate) };
    this.client = client;
    this.startSession = startSession;
    this.sendOldStamp = sendOldStamp;
  }
  async planSend(ctx: TransportPlanSendContext): Promise<TransportSendPlan> {
    const preparedAt = ctx.preparedAt ?? new Date();
    const connType = this.gate.connType;
    const toSend =
      connType && connType !== 'serial_bridge' && NON_IP_DKS_CONN_TYPES.includes(connType)
        ? namesForNonIpSend
        : undefined;
    const prepared = await ctx.prepareSend(ctx.store, ctx.phone, toSend);
    return { ...prepared, preparedAt, sendBlockers: [] };
  }
  async pull(
    what: PullKind,
    request: SessionParams,
    options: { onStatus?: OnStatus; transactionBytes?: string; signal?: AbortSignal } = {},
  ) {
    if (!this.gate.connType) throw new Error('SoapGateTransport.pull requires connType');
    const { onStatus, transactionBytes, signal } = options;
    const { files } = await pullFromGate(this.client(), what, request, {
      onStatus,
      transactionBytes,
      ...(signal ? { waitOptions: { signal } } : {}),
      connType: this.gate.connType,
      startSession: this.startSession,
    });
    return { files };
  }
  /**
   * While sendOldStamp is on, the upload carries new download stamps (the current time at 0x15 and 0x19 of a clone of
   * names.bin, as a direct send writes them), so another PC can tell the board was changed; on the incremental types
   * block 0 of a clone of the names.bin map is marked and the base's OldSendStamp is sent. The files and maps passed
   * in are never changed.
   */
  async push(
    request: SessionParams,
    { files, maps, onStatus, oldSendStamp }: PushOptions,
  ): Promise<PushResult> {
    const connType = this.gate.connType;
    if (!connType) throw new Error('SoapGateTransport.push requires connType');
    const startSession = this.startSession;
    const names = files['names.bin'];
    if (!this.sendOldStamp || !Buffer.isBuffer(names)) {
      const { status } = await pushToGate(this.client(), request, {
        files,
        maps,
        onStatus,
        connType,
        startSession,
      });
      return { status };
    }
    const incremental = NON_IP_DKS_CONN_TYPES.includes(connType);
    const stamped = Buffer.from(names);
    const now = Math.floor(Date.now() / 1000);
    stamped.writeUInt32LE(now, STAMP1_OFFSET);
    stamped.writeUInt32LE(now, STAMP2_OFFSET);
    let sentMaps = maps;
    const namesMap = maps?.['names.bin'];
    if (incremental && Buffer.isBuffer(namesMap) && namesMap.length) {
      const marked = Buffer.from(namesMap);
      marked[Math.floor(STAMP1_OFFSET / BLOCK_SIZE)] = 1;
      sentMaps = { ...maps, 'names.bin': marked };
    }
    const { status } = await pushToGate(this.client(), request, {
      files: { ...files, 'names.bin': stamped },
      maps: sentMaps,
      onStatus,
      connType,
      startSession,
      oldSendStamp: incremental ? (oldSendStamp ?? '') : '',
    });
    return { status, verifyIgnore: { 'names.bin': [[STAMP1_OFFSET, STAMPS_END]] } };
  }
  checkRelays() {
    if (!this.gate.connType) throw new Error('SoapGateTransport.checkRelays requires connType');
    return checkRelays(this.client(), { ...this.gate, connType: this.gate.connType });
  }
  controlRelays(
    desired: Record<number, boolean>,
    options: {
      knownCurrent?: RelayStatus[];
      verifyAfter?: boolean;
      beforeOpenDispatch?: () => void;
    } = {},
  ) {
    if (!this.gate.connType) throw new Error('SoapGateTransport.controlRelays requires connType');
    return controlRelays(
      this.client(),
      { ...this.gate, connType: this.gate.connType },
      desired,
      options,
    );
  }
}

function hasLinkCode(err: unknown): boolean {
  return err instanceof Error && 'linkCode' in err && typeof err.linkCode === 'string';
}

/** Network, RS-232 or Serial Bridge: the Series-30 byte stream from this server. */
class DirectGateTransport implements GateTransport {
  readonly kind: 'tcp' | 'serial' | 'bridge';
  private readonly gate: TransportGate;
  private readonly transports: TransportsConfig;
  private readonly hooks: TransportHooks;
  private readonly firmwareRange?: readonly [number, number];
  private readonly bridges?: BridgeLinks;
  private readonly bridgeTiming?: Partial<Series30Timing>;
  constructor(
    gate: TransportGate,
    transports: TransportsConfig,
    hooks: TransportHooks,
    firmwareRange?: readonly [number, number],
    bridges?: BridgeLinks,
    bridgeTiming?: Partial<Series30Timing>,
  ) {
    this.kind =
      gate.connType === 'rs232' ? 'serial' : gate.connType === 'serial_bridge' ? 'bridge' : 'tcp';
    this.gate = gate;
    this.transports = transports;
    this.hooks = hooks;
    this.firmwareRange = firmwareRange;
    this.bridges = bridges;
    this.bridgeTiming = bridgeTiming;
  }
  private effectiveTiming(): Partial<Series30Timing> | undefined {
    if (this.kind === 'bridge') {
      return {
        ...SERIAL_BRIDGE_TIMING,
        ...this.bridgeTiming,
        ...this.transports.bridge.timing,
        ...this.hooks.timing,
      };
    }
    return this.hooks.timing;
  }
  /** Validates the target once per operation (one DNS lookup) and opens a fresh link per connection attempt. */
  private async connector(opSignal?: AbortSignal): Promise<StreamFactory> {
    if (this.hooks.openStream) {
      const open = this.hooks.openStream;
      return (signal) => open(this.gate, signal ?? opSignal);
    }
    if (this.kind === 'bridge') {
      if (!this.transports.bridge.enabled) throw httpError(BRIDGES_OFF, 403, 'BRIDGES_OFF');
      if (!this.gate.bridgeDevice) throw httpError(BRIDGE_NONE, 409, 'BRIDGE_NONE');
      if (!this.bridges) throw httpError(BRIDGE_OFFLINE, 503, 'BRIDGE_OFFLINE');
      const deviceId = this.gate.bridgeDevice;
      const bridges = this.bridges;
      const creditWindowBytes = this.transports.bridge.creditWindowBytes;
      return (signal) => bridges.open(deviceId, { creditWindowBytes, signal: signal ?? opSignal });
    }
    if (this.kind === 'tcp') {
      const target = await validateNetworkTarget(
        this.gate.netHost ?? '',
        this.gate.netPort ?? defaultNetPortFor(this.gate.systemFamily),
        this.transports.network,
        this.hooks.lookup,
        opSignal,
      );
      return (signal) => openTcpStream(target, signal ?? opSignal);
    }
    const target = await validateSerialTarget(
      this.gate.serialDevice ?? '',
      this.gate.serialBaud,
      this.transports.serial,
      this.hooks.realpath,
      this.hooks.platform,
    );
    return (signal) =>
      openSerialStream(target, this.hooks.serialLoader, undefined, { signal: signal ?? opSignal });
  }
  async pull(
    what: PullKind,
    _request: SessionParams,
    { onStatus, signal }: { onStatus?: OnStatus; signal?: AbortSignal } = {},
  ) {
    const masterCode = requireGateMasterCode(this.gate.masterCode);
    const connect = await this.connector(signal);
    const options = {
      masterCode,
      onStatus,
      timing: this.effectiveTiming(),
      firmwareRange: this.firmwareRange,
      signal,
    };
    if (what === 'transactions')
      return {
        files: { 'rcv_out.bin': Buffer.from(await pullTransactionsImage(connect, options)) },
      };
    return {
      files: unpackFullHttpBin(Buffer.from(await pullResidentsImage(connect, options))) as Record<
        string,
        Buffer
      >,
    };
  }
  async push(
    _request: SessionParams,
    { files, onStatus, expectedStamps, signal }: PushOptions,
  ): Promise<PushResult> {
    const masterCode = requireGateMasterCode(this.gate.masterCode);
    for (const name of ['names.bin', 'phone.bin', 'cards.bin'])
      if (!Buffer.isBuffer(files[name])) throw new Error(`A send needs ${name}`);
    const image = packFullHttpBin(
      files as { 'names.bin': Buffer; 'phone.bin': Buffer; 'cards.bin': Buffer },
    );
    if (this.kind === 'bridge') {
      const unsafeSection = scanBridgeImageForTrigger(image);
      if (unsafeSection)
        throw httpError(BRIDGE_IMAGE_UNSAFE(unsafeSection), 409, 'BRIDGE_IMAGE_UNSAFE');
    }
    let bodyStarted = false;
    try {
      const result = await sendResidentsImage(await this.connector(signal), new Uint8Array(image), {
        masterCode,
        onStatus,
        timing: this.effectiveTiming(),
        firmwareRange: this.firmwareRange,
        expectedStamps,
        signal,
        onBodyStart:
          this.kind === 'bridge'
            ? () => {
                bodyStarted = true;
              }
            : undefined,
      });
      return {
        status: result.outcome === 'resumed' ? 'Complete (already on the gate)' : 'Complete',
        verifyIgnore: series30VerifyIgnore(result.firmware),
      };
    } catch (err) {
      if (this.kind === 'bridge' && bodyStarted && hasLinkCode(err)) {
        throw linkError(BRIDGE_LOST_DURING_SEND, 502);
      }
      throw err;
    }
  }
  async checkRelays({ signal }: { signal?: AbortSignal } = {}) {
    return parseRelayStatus(
      await getRelayCodes(await this.connector(signal), {
        timing: this.effectiveTiming(),
        signal,
      }),
    );
  }
  async controlRelays(
    desired: Record<number, boolean>,
    {
      knownCurrent,
      verifyAfter = true,
      beforeOpenDispatch,
      signal,
    }: {
      knownCurrent?: RelayStatus[];
      verifyAfter?: boolean;
      beforeOpenDispatch?: () => void;
      signal?: AbortSignal;
    } = {},
  ) {
    const connect = await this.connector(signal);
    const relayOpts = { timing: this.effectiveTiming(), signal };
    const before = knownCurrent
      ? knownCurrent.map((relay) => ({ ...relay }))
      : parseRelayStatus(await getRelayCodes(connect, relayOpts));
    const current = before.map((relay) => relay.code).join('');
    const wanted = before
      .map((relay) => (relay.relay in desired ? (desired[relay.relay] ? '1' : '0') : relay.code))
      .join('');
    const onDispatched = Object.values(desired).some(Boolean) ? beforeOpenDispatch : undefined;
    const { command, codes } = await setRelayCodes(
      connect,
      current,
      wanted,
      onDispatched ? { ...relayOpts, onDispatched } : relayOpts,
    );
    const after = verifyAfter
      ? parseRelayStatus(await getRelayCodes(connect, relayOpts))
      : parseRelayStatus(wanted);
    return { before, settings: command + codes, reply: 'O', after };
  }
}

// Resolves total 1812 relay count (2..8) from base `data1812.bin[0x17C2]`; defaults to 8 when missing or out of range.
async function resolve1812MaxRelays(
  phone: string,
  readBaseFile?: (phone: string, name: string) => Promise<Buffer | null>,
): Promise<number> {
  if (!readBaseFile) return SERIES1812_MAX_RELAYS;
  return maxRelaysFromData1812(await readBaseFile(phone, DATA1812_FILE));
}

// Validates that a 1812 push carries a 6,144-byte `data1812.bin` buffer.
function requireData1812Image(files: BoardFiles): Buffer {
  const image = files[DATA1812_FILE];
  if (!Buffer.isBuffer(image) || image.length !== SERIES1812_IMAGE_SIZE) {
    throw httpError(
      `${DATA1812_FILE} must be ${SERIES1812_IMAGE_SIZE} bytes (got ${image?.length ?? 'none'})`,
      400,
    );
  }
  return image;
}

interface Series1812TransportOptions {
  enable1812Writes?: boolean;
  readBaseFile?: (phone: string, name: string) => Promise<Buffer | null>;
}

// DoorKing 1812 DKS Cloud transport (`dks_cellular` and `im_server_modem`). Builds raw Session1812Params from gate credentials.
class Series1812SoapTransport implements GateTransport {
  readonly kind = 'soap' as const;
  private readonly gate: TransportGate;
  private readonly client: () => Soap1812Client;
  private readonly enable1812Writes: boolean;
  private readonly readBaseFile?: (phone: string, name: string) => Promise<Buffer | null>;
  constructor(
    gate: TransportGate,
    client: () => Soap1812Client,
    options: Series1812TransportOptions = {},
  ) {
    this.gate = { ...gate, phoneNumber: wirePhoneOf(gate) };
    this.client = client;
    this.enable1812Writes = Boolean(options.enable1812Writes);
    this.readBaseFile = options.readBaseFile;
  }
  private assertRelayCapable(): void {
    const connType = this.gate.connType;
    if (!connType) return;
    if (
      !capabilitiesFor(
        { connType, systemFamily: 'series1812' },
        { enable1812Writes: this.enable1812Writes },
      ).liveRelays
    ) {
      throw liveRelaysError(liveRelaysUnsupportedMessage(connType, 'series1812'), 409);
    }
  }
  private sessionRequest(what: PullKind | 'send', modelState?: Buffer) {
    return buildSession1812Request(what, {
      user: this.gate.user,
      password: this.gate.password,
      masterCode: this.gate.masterCode,
      phoneNumber: wirePhoneOf(this.gate),
      connType: this.gate.connType,
      modelState,
      setClock: what === 'send',
    });
  }
  async pull(
    what: PullKind,
    _request: SessionParams,
    options: { onStatus?: OnStatus; signal?: AbortSignal } = {},
  ) {
    if (!this.gate.connType) throw new Error('Series1812SoapTransport.pull requires connType');
    const req = this.sessionRequest(what);
    const { files } = await pullFromGate1812(this.client(), what, req, {
      onStatus: options.onStatus,
      ...(options.signal ? { waitOptions: { signal: options.signal } } : {}),
      connType: this.gate.connType,
    });
    return { files };
  }
  async push(_request: SessionParams, { files, onStatus }: PushOptions): Promise<PushResult> {
    if (!this.gate.connType) throw new Error('Series1812SoapTransport.push requires connType');
    assert1812WritesEnabled(this.enable1812Writes);
    const image = requireData1812Image(files);
    const req = this.sessionRequest('send', image);
    const { status } = await pushToGate1812(this.client(), req, {
      files,
      enable1812Writes: this.enable1812Writes,
      onStatus,
      connType: this.gate.connType,
    });
    return { status, verifyIgnore: series1812VerifyIgnore() };
  }
  async checkRelays() {
    this.assertRelayCapable();
    const maxRelays = await resolve1812MaxRelays(this.gate.phoneNumber, this.readBaseFile);
    return checkRelays1812(this.client(), {
      user: this.gate.user,
      password: this.gate.password,
      phoneNumber: wirePhoneOf(this.gate),
      masterCode: this.gate.masterCode,
      maxRelays,
    });
  }
  async controlRelays(
    desired: Record<number, boolean>,
    options: {
      knownCurrent?: RelayStatus[];
      verifyAfter?: boolean;
      beforeOpenDispatch?: () => void;
    } = {},
  ) {
    this.assertRelayCapable();
    const maxRelays = await resolve1812MaxRelays(this.gate.phoneNumber, this.readBaseFile);
    return controlRelays1812(
      this.client(),
      {
        user: this.gate.user,
        password: this.gate.password,
        phoneNumber: wirePhoneOf(this.gate),
        masterCode: this.gate.masterCode,
        maxRelays,
      },
      desired,
      options,
    );
  }
}

// DoorKing 1812 direct transport (`network_tcp` and `rs232`; RS-232 uses `rtscts: false` and has no live relays).
class Series1812DirectTransport implements GateTransport {
  readonly kind: 'tcp' | 'serial';
  private readonly gate: TransportGate;
  private readonly transports: TransportsConfig;
  private readonly hooks: TransportHooks;
  private readonly enable1812Writes: boolean;
  private readonly readBaseFile?: (phone: string, name: string) => Promise<Buffer | null>;
  constructor(
    gate: TransportGate,
    transports: TransportsConfig,
    hooks: TransportHooks,
    options: Series1812TransportOptions = {},
  ) {
    this.kind = gate.connType === 'rs232' ? 'serial' : 'tcp';
    this.gate = gate;
    this.transports = transports;
    this.hooks = hooks;
    this.enable1812Writes = Boolean(options.enable1812Writes);
    this.readBaseFile = options.readBaseFile;
  }
  private async connector(opSignal?: AbortSignal): Promise<StreamFactory> {
    if (this.hooks.openStream) {
      const open = this.hooks.openStream;
      return (signal) => open(this.gate, signal ?? opSignal);
    }
    if (this.kind === 'tcp') {
      const target = await validateNetworkTarget(
        this.gate.netHost ?? '',
        this.gate.netPort ?? defaultNetPortFor('series1812'),
        this.transports.network,
        this.hooks.lookup,
        opSignal,
      );
      return (signal) => openTcpStream(target, signal ?? opSignal);
    }
    const target = await validateSerialTarget(
      this.gate.serialDevice ?? '',
      this.gate.serialBaud,
      this.transports.serial,
      this.hooks.realpath,
      this.hooks.platform,
    );
    return (signal) =>
      openSerialStream(target, this.hooks.serialLoader, undefined, {
        rtscts: false,
        signal: signal ?? opSignal,
      });
  }
  async pull(
    what: PullKind,
    _request: SessionParams,
    { onStatus, signal }: { onStatus?: OnStatus; signal?: AbortSignal } = {},
  ): Promise<{ files: BoardFiles; boardInfo: BoardInfo }> {
    const masterCode = requireGateMasterCode(this.gate.masterCode);
    const connect = await this.connector(signal);
    const options = {
      masterCode,
      mode: this.kind === 'serial' ? ('serial' as const) : ('network' as const),
      onStatus,
      timing: this.hooks.series1812Timing,
      signal,
    };
    if (what === 'transactions') {
      const result = await pullTransactions1812(connect, options);
      return { files: { 'rcv_out.bin': Buffer.from(result.data) }, boardInfo: result.boardInfo };
    }
    const result = await pullResidents1812(connect, options);
    return { files: { [DATA1812_FILE]: Buffer.from(result.data) }, boardInfo: result.boardInfo };
  }
  async push(
    _request: SessionParams,
    { files, onStatus, signal }: PushOptions,
  ): Promise<PushResult> {
    assert1812WritesEnabled(this.enable1812Writes);
    const masterCode = requireGateMasterCode(this.gate.masterCode);
    const image = requireData1812Image(files);
    const connect = await this.connector(signal);
    const result = await sendResidents1812(connect, new Uint8Array(image), {
      masterCode,
      mode: this.kind === 'serial' ? 'serial' : 'network',
      onStatus,
      timing: this.hooks.series1812Timing,
      signal,
    });
    return {
      status: 'Complete',
      verifyIgnore: series1812VerifyIgnore(),
      boardInfo: result.boardInfo,
    };
  }
  async checkRelays({ signal }: { signal?: AbortSignal } = {}) {
    if (this.kind !== 'tcp')
      throw liveRelaysError(liveRelaysUnsupportedMessage(this.gate.connType, 'series1812'), 409);
    return checkRelays1812Direct(this.gate, {
      network: this.transports.network,
      readBaseFile: this.readBaseFile,
      lookup: this.hooks.lookup,
      timing: this.hooks.series1812RelayTiming,
      signal,
    });
  }
  async controlRelays(
    desired: Record<number, boolean>,
    options: {
      knownCurrent?: RelayStatus[];
      verifyAfter?: boolean;
      beforeOpenDispatch?: () => void;
      signal?: AbortSignal;
    } = {},
  ) {
    if (this.kind !== 'tcp')
      throw liveRelaysError(liveRelaysUnsupportedMessage(this.gate.connType, 'series1812'), 409);
    const { signal, ...relayOptions } = options;
    return controlRelays1812Direct(
      this.gate,
      desired,
      {
        network: this.transports.network,
        readBaseFile: this.readBaseFile,
        lookup: this.hooks.lookup,
        timing: this.hooks.series1812RelayTiming,
        signal,
      },
      relayOptions,
    );
  }
}

/**
 * The link to use for a gate of a family with the Series 30 stream (called by that family's adapter; a family without
 * a transport refuses in its own factory).
 *
 * @param gate - The gate (connection type, target, login, master code).
 * @param deps - Server transports settings, the DKS Cloud client, test hooks.
 * @returns The gate's transport.
 */
export function createGateTransport(gate: TransportGate, deps: TransportDeps): GateTransport {
  if (isClientConnType(gate.connType)) throw httpError(LOCAL_SERIAL_ONLY, 409);
  if (gate.connType === 'serial_bridge' || isDirectConnType(gate.connType)) {
    return new DirectGateTransport(
      gate,
      deps.transports ?? DISABLED,
      deps.hooks ?? {},
      deps.firmwareRange,
      deps.bridges,
      deps.bridgeTiming,
    );
  }
  return new SoapGateTransport(
    gate,
    deps.client as () => SoapClient,
    deps.startSession,
    deps.sendOldStamp,
  );
}

// Creates the DoorKing 1812 transport for DKS Cloud (`dks_cellular`/`im_server_modem`) or direct links (`network_tcp`/`rs232`).
export function createSeries1812Transport(gate: TransportGate, deps: TransportDeps): GateTransport {
  if (isClientConnType(gate.connType)) throw httpError(LOCAL_SERIAL_ONLY, 409);
  if (gate.connType && !SERIES1812_CONN_TYPES.includes(gate.connType)) {
    throw httpError(
      `Connection type ${gate.connType} is not supported for DoorKing 1812 gates.`,
      400,
    );
  }
  const options: Series1812TransportOptions = {
    enable1812Writes: deps.enable1812Writes,
    readBaseFile: deps.readBaseFile,
  };
  if (isDirectConnType(gate.connType)) {
    return new Series1812DirectTransport(
      gate,
      deps.transports ?? DISABLED,
      deps.hooks ?? {},
      options,
    );
  }
  return new Series1812SoapTransport(gate, deps.client as () => Soap1812Client, options);
}

/** Client and configuration statuses passed through to the caller; anything else is a gate connection failure (502). */
const PASSED_STATUSES = new Set([400, 403, 409, 503]);

/** Bridge `LinkError.linkCode` values published in HTTP JSON by `gateCallFailure`. */
const PUBLISHABLE_BRIDGE_LINK_CODES: ReadonlySet<LinkErrorCode> = new Set([
  'BRIDGE_OFFLINE',
  'BRIDGE_NOT_READY',
  'BRIDGE_BUSY',
  'BRIDGE_IN_USE',
  'BRIDGE_RADIO_UPDATE_MODE',
]);

/** Bridge codes projected to a resident-safe `503 BRIDGE_OFFLINE` reply. */
const RESIDENT_BRIDGE_OFFLINE_CODES: ReadonlySet<string> = new Set([
  ...PUBLISHABLE_BRIDGE_LINK_CODES,
  'BRIDGE_NONE',
]);

/**
 * The reply for a failed gate call: its own status when it is a client or configuration answer (400, 403, 409, 503),
 * else 502; gate admins also see the target detail of a direct-link error, everyone else a scrubbed message.
 *
 * @param err - The error.
 * @param [options] - admin: show the target detail.
 * @returns HTTP status and message.
 */
export function gateCallFailure(
  err: unknown,
  { admin = false }: { admin?: boolean } = {},
): { status: number; error: string; code?: string } {
  const {
    status,
    detail,
    message,
    code: errCode,
    linkCode,
  } = err as {
    status?: number;
    detail?: string;
    message?: string;
    code?: unknown;
    linkCode?: unknown;
  };
  const httpStatus = status !== undefined && PASSED_STATUSES.has(status) ? status : 502;
  const text = String(message ?? err);
  const bridgeCode =
    typeof errCode === 'string' && errCode.startsWith('BRIDGE')
      ? errCode
      : typeof linkCode === 'string' && PUBLISHABLE_BRIDGE_LINK_CODES.has(linkCode as LinkErrorCode)
        ? linkCode
        : undefined;
  return {
    status: httpStatus,
    error: admin ? (detail ? `${text} (${detail})` : text) : scrubLinkTargets(text),
    ...(bridgeCode !== undefined ? { code: bridgeCode } : {}),
  };
}

/**
 * A failed relay call as a resident sees it on a direct-link gate: a fixed message per status, never the target.
 *
 * @param failure - From gateCallFailure.
 * @param connType - Gate connection type.
 * @returns Resident-safe HTTP status, message, and optional code.
 */
export function residentGateFailure(
  failure: { status: number; error: string; code?: string },
  connType?: ConnType | 'serial_bridge',
): { status: number; error: string; code?: string } {
  const { status, error, code } = failure;
  if (code !== undefined && RESIDENT_BRIDGE_OFFLINE_CODES.has(code)) {
    return { status: 503, error: BRIDGE_OFFLINE_RESIDENT, code: 'BRIDGE_OFFLINE' };
  }
  if (connType === 'serial_bridge' && status === 503) {
    return { status: 503, error: BRIDGE_OFFLINE_RESIDENT };
  }
  if (status === 409) return { status: 409, error };
  if (status === 403) {
    return {
      status: 403,
      error: 'Direct gate connections are disabled for this gate on this server',
    };
  }
  if (status === 503) {
    return { status: 503, error: 'The gate serial driver is not available on this server' };
  }
  if (status === 400) {
    return {
      status: 400,
      error: 'The gate connection settings are not valid. Contact management.',
    };
  }
  return { status: 502, error: 'Could not reach the gate' };
}
