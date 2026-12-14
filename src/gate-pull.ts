/**
 * @module src/gate-pull
 *
 * Gate sessions through DKS Cloud: start a session, request transactions or resident data (or send resident
 * data), wait for the gate to finish, download the files and always end the session.
 */
import { isTransientDksError, isTransientDksReply, type DksCloudClient, type SessionSeries30Params, type SessionSeries4eParams } from './dks-cloud.ts';
import { FULLHTTP_SIZE, isBlankStampPair, packFullHttpBin, readDownloadStamps, unpackFullHttpBin } from './board-files.ts';
import { httpError } from './errors.ts';
import { applyBoardProfile, familyLabel, profileRules, profileUnsupportedMessage, removedBy } from './board-profiles.ts';
import { relayCommandLetter, SERIAL_BAUDS } from './transports/link-target.ts';
import {
  CONN_TYPES, isClientConnType, type BoardModel, type BoardRevision, type ConnType, type GateCapabilities, type MemPlus, type SystemFamily,
} from './types.ts';

export { isClientConnType };

export const SERIES30_CONN_TYPES: readonly ConnType[] = [...CONN_TYPES];
export const SERIES1812_CONN_TYPES: readonly ConnType[] = ['dks_cellular', 'im_server_modem', 'network_tcp', 'rs232', 'local_serial'];
/** Series 4E boards have no TCP/IP link: IM Server Modem through DKS Cloud, RS-232 Direct or Web Serial only. */
export const SERIES4E_CONN_TYPES: readonly ConnType[] = ['im_server_modem', 'rs232', 'local_serial'];
export const SERIES30_IMAGE_SIZE = FULLHTTP_SIZE;
export const SERIES1812_IMAGE_SIZE = 6_144;
export const SERIES30_MAX_RELAYS = 19;
export const SERIES1812_MAX_RELAYS = 8;
export const SERIES30_BUILT_IN_RELAYS = 3;
export const SERIES1812_BUILT_IN_RELAYS = 2;
export const SERIES30_ENTRY_CODE_DIGITS = 4;
export const SERIES1812_ENTRY_CODE_DIGITS = 5;

const FAMILY_MAX_RELAYS: Record<SystemFamily, number> = {
  series30: SERIES30_MAX_RELAYS,
  series4e: SERIES30_MAX_RELAYS,
  series1812: SERIES1812_MAX_RELAYS,
};

/**
 * Maximum hardware relay count of a gate family (`19` for Series 30 and Series 4E, `8` for 1812), whatever the board
 * profile offers: it bounds relay numbers that must stay valid when a profile stops offering the relay.
 */
export function maxRelaysForFamily(systemFamily: SystemFamily): number {
  return FAMILY_MAX_RELAYS[systemFamily];
}

export type PullKind = 'transactions' | 'residents';
type Client = Pick<DksCloudClient, 'startSessionSeries30' | 'startSessionSeries4e' | 'receiveTransactionData' | 'receiveResidentData'
  | 'waitForSession' | 'getDataFile' | 'endSession' | 'sendResidentData' | 'getRelays' | 'setRelays'>
  & Partial<Pick<DksCloudClient, 'cancelSession'>>;

/** What a session is started with: the StartSessionSeries30 parameters, and the MemPLUS flag StartSessionSeries4e also sends. */
export type SessionParams = SessionSeries30Params & { memPlus?: MemPlus };
/**
 * How the DKS Cloud session of a pull or send is opened: the SOAP operation, which is the one called, and its parameters
 * built from the request. A family's transport factory may give its own.
 */
export type StartSession =
  | { operation: 'StartSessionSeries30'; params(request: SessionParams): SessionSeries30Params }
  | { operation: 'StartSessionSeries4e'; params(request: SessionParams): SessionSeries4eParams };
const startSessionSeries30: StartSession = { operation: 'StartSessionSeries30', params: (request) => request };

/**
 * Starts a session and checks the id it answers. A refusal names the SOAP operation of `startSession`.
 *
 * @param client - DKS Cloud SOAP client instance.
 * @param request - `SessionParams` value.
 * @param startSession - The operation to open the session with.
 * @returns Promise resolving to the session id.
 * @throws Error when the reply is not a session id.
 */
async function openSession(client: Client, request: SessionParams, startSession: StartSession): Promise<string> {
  const reply = startSession.operation === 'StartSessionSeries4e'
    ? client.startSessionSeries4e(startSession.params(request))
    : client.startSessionSeries30(startSession.params(request));
  const sessionId = String(await reply).trim();
  if (!sessionId || /error|fail|invalid/i.test(sessionId)) throw new Error(`${startSession.operation}: ${sessionId}`);
  return sessionId;
}

/** How each connection type talks to the gate (DoorKing32's communication types + browser Web Serial). */
export const CONN_TYPE_META = {
  dks_cellular: {
    label: 'DKS Cellular', isClientMode: false, supportsLiveRelays: true, fullImageSync: false, incrementalTransactions: false,
    serverInitiated: true, defaultDialDelay: '3', sessionTimeoutMinutes: 15, relayComType: 'DKS Cellular' as const,
  },
  dks_data_ip: {
    label: 'DKS Data over IP', isClientMode: true, supportsLiveRelays: true, fullImageSync: true, incrementalTransactions: false,
    serverInitiated: true, defaultDialDelay: '3', sessionTimeoutMinutes: 15, relayComType: 'DKS Data over IP' as const,
  },
  dks_voip: {
    label: 'DKS VoIP Voice + Data', isClientMode: true, supportsLiveRelays: true, fullImageSync: true, incrementalTransactions: false,
    serverInitiated: true, defaultDialDelay: '3', sessionTimeoutMinutes: 15, relayComType: 'DKS VoIP Voice + Data' as const,
  },
  im_server_modem: {
    label: 'IM Server Modem', isClientMode: false, supportsLiveRelays: false, fullImageSync: false, incrementalTransactions: true,
    serverInitiated: true, defaultDialDelay: '20', sessionTimeoutMinutes: 20, relayComType: null,
  },
  // Direct links (Series-30 raw stream from this server, see src/transports); the SOAP-only fields do not apply.
  network_tcp: {
    label: 'Network (TCP)', isClientMode: false, supportsLiveRelays: true, fullImageSync: true, incrementalTransactions: false,
    serverInitiated: true, defaultDialDelay: '3', sessionTimeoutMinutes: 15, relayComType: null,
  },
  rs232: {
    label: 'RS-232 Direct', isClientMode: false, supportsLiveRelays: true, fullImageSync: true, incrementalTransactions: false,
    serverInitiated: true, defaultDialDelay: '3', sessionTimeoutMinutes: 15, relayComType: null,
  },
  serial_bridge: {
    label: 'Serial Bridge', isClientMode: false, supportsLiveRelays: true, fullImageSync: true, incrementalTransactions: false,
    serverInitiated: true, defaultDialDelay: '3', sessionTimeoutMinutes: 15, relayComType: null,
  },
  // Client-bridged RS-232 over browser Web Serial API (no server-initiated transfers).
  local_serial: {
    label: 'Local RS-232 (Web Serial)', isClientMode: false, supportsLiveRelays: false, fullImageSync: true, incrementalTransactions: false,
    serverInitiated: false, defaultDialDelay: '3', sessionTimeoutMinutes: 15, relayComType: null,
  },
} as const satisfies Record<ConnType, {
  label: string; isClientMode: boolean; supportsLiveRelays: boolean; fullImageSync: boolean; incrementalTransactions: boolean;
  serverInitiated: boolean; defaultDialDelay: string; sessionTimeoutMinutes: number; relayComType: string | null;
}>;

/**
 * The non-IP DKS Cloud links: they carry names.bin as its own file (63,104 bytes in 10-area-code mode, as DoorKing32
 * sends it), send change maps and carry OldSendStamp.
 */
export const NON_IP_DKS_CONN_TYPES: readonly ConnType[] = ['dks_cellular', 'im_server_modem'];

export const LIVE_RELAYS_UNSUPPORTED = 'Live relay control is not supported for IM Server Modem connections.';
export const LOCAL_SERIAL_ONLY = 'This gate uses Local RS-232 (Web Serial). Connect from a desktop Chrome or Edge browser with a USB-to-RS-232 adapter to sync or test relays.';

const LIVE_RELAYS_UNSUPPORTED_BY_FAMILY: Record<SystemFamily, (connType: ConnType | null | undefined) => string> = {
  series30: (connType) => (isClientConnType(connType)
    ? 'Server-side live relays are not available for Local RS-232 gates. Plug in via Web Serial from a desktop browser to test relays on-site.'
    : LIVE_RELAYS_UNSUPPORTED),
  series4e: () => 'Live relay control is not supported on Series 4E gates.',
  series1812: (connType) => {
    if (isClientConnType(connType)) return 'Live relay control is not supported over Local RS-232 (Web Serial) for DoorKing 1812 gates.';
    if (connType === 'rs232') {
      return 'Live relay control is not supported over RS-232 Direct for DoorKing 1812 gates. Use DKS Cellular or Network (TCP) for live relays.';
    }
    return LIVE_RELAYS_UNSUPPORTED;
  },
};

/** Returns the appropriate 409 message when server-side live relays are not supported for a gate's family & connection type. */
export function liveRelaysUnsupportedMessage(connType: ConnType | null | undefined, systemFamily: SystemFamily): string {
  return LIVE_RELAYS_UNSUPPORTED_BY_FAMILY[systemFamily](connType);
}

/** A gate as the relay refusal texts read it: its connection, family and board profile (an omitted input is Not set). */
type ProfiledGate = {
  connType?: ConnType | null; systemFamily: SystemFamily;
  boardModel?: BoardModel | null; boardRevision?: BoardRevision | null; memPlus?: MemPlus | null;
};

/**
 * The 409 text for a gate without live relays: the board revision it needs when the profile took them away, otherwise
 * the text for its family and connection type.
 *
 * @param gate - The gate.
 * @param caps - The capabilities that refused (profiled or base).
 * @returns The text of the refusal.
 */
export function liveRelaysRefusal(gate: ProfiledGate, caps: Pick<GateCapabilities, 'liveRelaysReason'>): string {
  return caps.liveRelaysReason === 'boardRevision'
    ? profileUnsupportedMessage(gate, 'liveRelays')
    : liveRelaysUnsupportedMessage(gate.connType, gate.systemFamily);
}

/**
 * The 409 text for a gate without the Web Serial relay test: the sentence of liveRelaysRefusal when the board revision
 * took it away, otherwise the family's.
 *
 * @param gate - The gate.
 * @returns The text of the refusal.
 */
export function localRelaysRefusal(gate: ProfiledGate): string {
  const inputs = { boardModel: gate.boardModel ?? null, boardRevision: gate.boardRevision ?? null, memPlus: gate.memPlus ?? null };
  return removedBy(gate.systemFamily, inputs, 'localRelays') === 'boardRevision'
    ? profileUnsupportedMessage(gate, 'liveRelays')
    : `Local serial relay control is not supported on ${familyLabel(gate.systemFamily)} gates.`;
}

/**
 * A connection type from a request: blank means DKS Cellular, anything not in CONN_TYPES is refused.
 *
 * @param value - The given connection type.
 * @returns The connection type.
 * @throws HTTP 400 when the value is not a known connection type.
 */
export function checkConnType(value: unknown): ConnType {
  if (value === undefined || value === null || value === '') return 'dks_cellular';
  if (!(CONN_TYPES as readonly unknown[]).includes(value)) {
    throw httpError('Connection type must be dks_cellular, dks_data_ip, dks_voip, im_server_modem, network_tcp, rs232, serial_bridge, or local_serial', 400);
  }
  return value as ConnType;
}

const metaOf = (connType: ConnType = 'dks_cellular') => CONN_TYPE_META[connType] ?? CONN_TYPE_META.dks_cellular;

type FamilyCapabilities = Omit<GateCapabilities, 'systemFamily' | 'liveRelays' | 'liveRelaysReason' | 'allowedConnTypes'>;

/** A family's capabilities before the board profile: which connection types carry live relays, and the other values. */
interface FamilyCapabilitySet {
  connTypes: readonly ConnType[];
  liveRelaysOn(connType: ConnType): boolean;
  values(connType: ConnType, opts: { enable1812Writes: boolean }): FamilyCapabilities;
}

function series30Values(connType: ConnType): FamilyCapabilities {
  const meta = metaOf(connType);
  return {
    fullImageSync: meta.fullImageSync,
    incrementalTransactions: meta.incrementalTransactions,
    serverInitiated: meta.serverInitiated,
    maxRelays: SERIES30_MAX_RELAYS,
    builtInRelays: SERIES30_BUILT_IN_RELAYS,
    maxDirectorySlots: 3000,
    imageSizeBytes: SERIES30_IMAGE_SIZE,
    writesEnabled: true,
    supportsTracker: true,
    supportsElevators: true,
    supportsApb: true,
    supportsAreaCodes: true,
    supportsDirDigits: true,
    supportsHiddenDirectory: true,
    supportsFlashCodes: false,
    supportsCallForward: false,
    supportsDnd: false,
    supportsBoardEmail: false,
    supportsDeviceTypes: false,
    supportsResidentTimeZones: false,
    entryCodeDigits: SERIES30_ENTRY_CODE_DIGITS,
    areaCodeModes: [10, 255],
    supportsOutsideLineDigit: true,
    supportsDownloadStamps: true,
    supportsMemPlus: false,
    supportsRelay0: true,
    supportsCards: true,
    supportsSecurityLevels: true,
    serialBauds: [...SERIAL_BAUDS],
    localRelays: true,
  };
}

const FAMILY_CAPABILITIES: Record<SystemFamily, FamilyCapabilitySet> = {
  series30: { connTypes: SERIES30_CONN_TYPES, liveRelaysOn: (connType) => metaOf(connType).supportsLiveRelays, values: series30Values },
  // No Series 4E live or Web Serial relay path is known, so both stay off; APB editing is hidden until it is verified.
  series4e: {
    connTypes: SERIES4E_CONN_TYPES,
    liveRelaysOn: () => false,
    values: (connType) => ({
      ...series30Values(connType),
      supportsApb: false,
      areaCodeModes: [10],
      supportsOutsideLineDigit: false,
      supportsMemPlus: true,
      localRelays: false,
    }),
  },
  series1812: {
    connTypes: SERIES1812_CONN_TYPES,
    liveRelaysOn: (connType) => connType === 'dks_cellular' || connType === 'network_tcp',
    values: (connType, opts) => ({
      fullImageSync: true,
      incrementalTransactions: false,
      serverInitiated: !isClientConnType(connType),
      maxRelays: SERIES1812_MAX_RELAYS,
      builtInRelays: SERIES1812_BUILT_IN_RELAYS,
      maxDirectorySlots: 100,
      imageSizeBytes: SERIES1812_IMAGE_SIZE,
      writesEnabled: Boolean(opts.enable1812Writes),
      supportsTracker: false,
      supportsElevators: false,
      supportsApb: false,
      supportsAreaCodes: false,
      supportsDirDigits: false,
      supportsHiddenDirectory: false,
      supportsFlashCodes: true,
      supportsCallForward: true,
      supportsDnd: true,
      supportsBoardEmail: true,
      supportsDeviceTypes: true,
      supportsResidentTimeZones: true,
      entryCodeDigits: SERIES1812_ENTRY_CODE_DIGITS,
      areaCodeModes: [],
      supportsOutsideLineDigit: false,
      supportsDownloadStamps: false,
      supportsMemPlus: false,
      supportsRelay0: true,
      supportsCards: true,
      supportsSecurityLevels: true,
      serialBauds: [...SERIAL_BAUDS],
      localRelays: false,
    }),
  },
};

/**
 * What a gate allows: the capabilities of its system family and connection type, less what its board profile takes
 * away. Both `gate.systemFamily` and `opts.enable1812Writes` are required so TypeScript catches missed callers and
 * 1812 flash writes remain fail-closed unless opted in.
 *
 * @param gate - Gate connection type, system family and board profile inputs (an omitted input is Not set).
 * @param opts - Server feature gates (`enable1812Writes`).
 * @returns The gate's full capability vector.
 */
export function capabilitiesFor(
  gate: {
    connType: ConnType; systemFamily: SystemFamily;
    boardModel?: BoardModel | null; boardRevision?: BoardRevision | null; memPlus?: MemPlus | null;
  },
  opts: { enable1812Writes: boolean },
): GateCapabilities {
  const family = FAMILY_CAPABILITIES[gate.systemFamily];
  const liveRelays = family.liveRelaysOn(gate.connType);
  const base: GateCapabilities = {
    systemFamily: gate.systemFamily,
    liveRelays,
    ...(!liveRelays && { liveRelaysReason: family.connTypes.some((connType) => family.liveRelaysOn(connType)) ? 'connection' as const : 'family' as const }),
    ...family.values(gate.connType, opts),
    allowedConnTypes: [...family.connTypes],
  };
  const inputs = { boardModel: gate.boardModel ?? null, boardRevision: gate.boardRevision ?? null, memPlus: gate.memPlus ?? null };
  return applyBoardProfile(base, profileRules(gate.systemFamily, inputs.boardModel), inputs);
}

type WaitOptions = Parameters<DksCloudClient['waitForSession']>[1];
type OnStatus = (status: string) => void;

/**
 * The gate's settings a session is started with (blank or missing ones take GATE_DEFAULTS), its DKS login, and for a
 * send the resident counts.
 */
export type SessionOptions = Partial<Record<keyof typeof GATE_DEFAULTS, string | undefined>> & {
  user?: string; password?: string; masterCode?: string; phoneNumber?: string; residentCounts?: number[]; connType?: ConnType;
  memPlus?: MemPlus;
};

interface RelayStatus { relay: number; code: string; state: string }

interface ControlRelaysOptions {
  knownCurrent?: RelayStatus[];
  verifyAfter?: boolean;
}

interface RelayCredentials {
  user?: string; password?: string; phoneNumber?: string; masterCode?: string; comType?: string; connType?: ConnType;
  attempts?: number; retryMs?: number; onStatus?: OnStatus;
}

const PULL_FILES: Record<PullKind, string[]> = {
  transactions: ['rcv_out.bin'],
  residents: ['names.bin', 'phone.bin', 'cards.bin'],
};

export const GATE_DEFAULTS = {
  siteName: 'Site',
  memorySize: '3000',
  areaCodes: '255 Area Codes', // the default in the DoorKing 6.5 manual (1.2.12, 3.1.2)
  modelNumber: '1833/1835/1837/1838',
  antiPassBack: 'N',
  interface1816: 'N',
  dialDelay: '3',
};

const MEMORY_SIZES = ['1000', '2000', '3000'];

export const ZERO_MARKER = '000000000000000000000000';

/** Communication types offered by DoorKing32. Only the DKS ones go through DKS Cloud. */
const COM_TYPES = ['DKS Cellular', 'DKS Data over IP', 'DKS VoIP Voice + Data', 'IM Server Modem',
  'Modem-to-Modem', 'Network', 'RS232', 'Diagnostics'];
const CLOUD_COM_TYPES = COM_TYPES.slice(0, 3);

/**
 * UserID suffix per session kind. A send carries two resident counts (DoorKing32 FUN_004f7320).
 *
 * @param what - Transfer kind (`residents`, `transactions`, `send`, or `snapshots`).
 * @param residentCounts - `unknown` value.
 * @returns `string` result.
 * @throws Error when validation or the underlying operation fails.
 */
function sessionTag(what: string, residentCounts: unknown): string {
  if (what === 'transactions') return '-1,-2';
  if (what === 'residents') return '-1,-1';
  if (!Array.isArray(residentCounts) || residentCounts.length !== 2 || !residentCounts.every(Number.isInteger)) {
    throw new Error('A send needs residentCounts [a, b]');
  }
  return residentCounts.join(',');
}

/**
 * StartSessionSeries30 parameters. Relay holds are always 'NNN' (no relay held open).
 * what = 'transactions' | 'residents' (pulls) | 'send' (needs o.residentCounts). Client mode connection types (DKS Data
 * over IP, DKS VoIP Voice + Data) send the master code as "<code>,Client"; the dial delay defaults per connection type.
 *
 * @param what - Transfer kind (`residents`, `transactions`, `send`, or `snapshots`).
 * @param options - Optional settings.
 * @returns `SessionParams & { userId: string }` result (`memPlus` only when given).
 * @throws Error when validation or the underlying operation fails.
 */
export function buildSessionRequest(what: string, options: SessionOptions): SessionParams & { userId: string } {
  if (!PULL_FILES[what as PullKind] && what !== 'send') throw new Error('what must be "transactions", "residents" or "send"');
  for (const k of ['user', 'password', 'masterCode', 'phoneNumber'] as const) {
    if (!options[k]) throw new Error(`Missing ${k}`);
  }
  const meta = metaOf(options.connType);
  const given = Object.fromEntries(Object.entries(options).filter(([k, v]) => k !== 'connType' && v != null && v !== '')
    .map(([k, v]) => [k, String(v)]));
  const gate: Record<string, string> = { ...GATE_DEFAULTS, dialDelay: meta.defaultDialDelay, ...given };
  if (!MEMORY_SIZES.includes(String(gate.memorySize))) {
    throw new Error(`System memory must be ${MEMORY_SIZES.join(', ')} (got "${gate.memorySize}")`);
  }
  return {
    userId: `${options.user}/6.5.b[${gate.siteName}]{${sessionTag(what, options.residentCounts)}}`,
    password: options.password,
    userTime: new Date().toLocaleString('en-US'),
    dialDelay: gate.dialDelay,
    masterCode: meta.isClientMode ? `${options.masterCode},Client` : options.masterCode,
    memorySize: gate.memorySize,
    phoneNumber: options.phoneNumber,
    relay012Hold: 'NNN',
    interface1816: gate.interface1816,
    antiPassBack: gate.antiPassBack,
    modelNumber: gate.modelNumber,
    areaCodes: gate.areaCodes,
    ...(options.memPlus && { memPlus: options.memPlus }),
  };
}

/**
 * Copy of the request that is safe to print or log.
 *
 * @param request - `T` value.
 * @param [user] - Local account username (or actor name for audit logs).
 * @returns Operation result.
 */
export function maskRequest<T extends { userId: string }>(request: T, user?: string) {
  return {
    ...request,
    userId: user ? request.userId.split(user).join('<user>') : request.userId,
    password: '<hidden>',
    masterCode: '<hidden>',
  };
}

/**
 * Ends a session, first asking the cloud to cancel it when the transfer failed or timed out (so the account is not left
 * in "Session already in progress").
 *
 * @param client - DKS Cloud SOAP client instance.
 * @param sessionId - Active DKS Cloud session identifier.
 * @param failed - Whether the transfer failed while the session was open.
 * @param onStatus - Callback receiving progress lines.
 */
async function closeSession(client: Client, sessionId: string, failed: boolean, onStatus: OnStatus): Promise<void> {
  if (failed && client.cancelSession) {
    onStatus(`CancelSession: ${await client.cancelSession(sessionId).catch((error: Error) => error.message)}`);
  }
  onStatus(`EndSession: ${await client.endSession(sessionId).catch((error: Error) => error.message)}`);
}

/** How a pull runs: the transaction marker, progress callback, wait settings and connection type. */
interface PullFromGateOptions {
  marker?: string; transactionBytes?: string; onStatus?: OnStatus; waitOptions?: WaitOptions; connType?: ConnType;
  startSession?: StartSession;
}

/**
 * Runs one pull. Returns { sessionId, status, files: { name: Buffer } }. Client mode connection types read residents as
 * one FULLHTTP.BIN image (GetDataFile "names.bin"), split here into names.bin, phone.bin and cards.bin. The session wait
 * defaults to the connection type's timeout (20 minutes for IM Server Modem, 15 otherwise).
 *
 * @param client - DKS Cloud SOAP client instance.
 * @param what - Transfer kind (`residents`, `transactions`, `send`, or `snapshots`).
 * @param request - `SessionParams` value.
 * @param [options] - Options object.
 * @param [options.marker] - Marker.
 * @param [options.transactionBytes] - 12-byte TransactionBytes marker (hex) for incremental transaction pulls.
 * @param [options.onStatus] - Callback receiving progress lines.
 * @param [options.waitOptions] - Wait options.
 * @param [options.connType] - The gate's connection type.
 * @param [options.startSession] - How the session is opened (default StartSessionSeries30).
 * @returns Promise resolving to `{ sessionId: string; status: string; files: Record<string, Buffer> }`.
 * @throws Error when validation or the underlying operation fails.
 */
export async function pullFromGate(
  client: Client, what: PullKind, request: SessionParams,
  { marker = ZERO_MARKER, transactionBytes, onStatus = () => {}, waitOptions, connType, startSession = startSessionSeries30 }: PullFromGateOptions = {},
): Promise<{ sessionId: string; status: string; files: Record<string, Buffer> }> {
  const meta = metaOf(connType);
  const sessionId = await openSession(client, request, startSession);
  onStatus(`Session ${sessionId}`);
  let failed = true;
  try {
    const reply = what === 'transactions'
      ? await client.receiveTransactionData(sessionId, transactionBytes || marker)
      : await client.receiveResidentData(sessionId);
    onStatus(`Request reply: ${reply}`);
    const { status, success } = await client.waitForSession(sessionId,
      { timeoutMs: meta.sessionTimeoutMinutes * 60_000, ...waitOptions, onStatus });
    if (!success) throw new Error(`Session finished without success: ${status}`);
    let files: Record<string, Buffer> = {};
    if (what === 'residents' && meta.fullImageSync) {
      files = unpackFullHttpBin(await client.getDataFile(sessionId, 'names.bin'));
    } else {
      for (const file of PULL_FILES[what]) files[file] = await client.getDataFile(sessionId, file);
    }
    failed = false;
    return { sessionId, status, files };
  } finally {
    await closeSession(client, sessionId, failed, onStatus);
  }
}

/**
 * SendResidentData reply check as in DoorKing32: "Error" is retried unless it says "already in progress".
 *
 * @param reply - Fastify reply object.
 * @returns True when the condition holds.
 */
const sendAccepted = (reply: string): boolean => !/Error/.test(reply) || /already in progress/.test(reply);

/**
 * The OldSendStamp of a send, as DoorKing32 builds it: the decimal value of download stamp 2 (high 32 bits) and stamp 1
 * (low 32 bits) of `names.bin`. Empty for a board never programmed (both stamps 0 or both 0xFFFFFFFF).
 *
 * @param names - The `names.bin` whose stamps the board should still hold (the base copy).
 * @returns The decimal string, or `''`.
 */
export function oldSendStamp(names: Uint8Array): string {
  const { stamp1, stamp2 } = readDownloadStamps(names);
  if (isBlankStampPair(stamp1, stamp2)) return '';
  return ((BigInt(stamp2) << 32n) | BigInt(stamp1)).toString();
}

const STAMP_FAILURE_HINT = 'If this system was programmed from another PC, pull residents first.';

/** What a send writes (files and their change maps) and how it waits and retries. */
interface PushToGateOptions {
  files?: Record<string, Buffer>; maps?: Record<string, Buffer>; oldSendStamp?: string; onStatus?: OnStatus;
  waitOptions?: WaitOptions; attempts?: number; retryMs?: number; connType?: ConnType; startSession?: StartSession;
}

/**
 * Sends the resident files to the gate (request from buildSessionRequest('send', ...)).
 * Up to `attempts` SendResidentData calls, then waits for the session. Returns { sessionId, status }. Client mode
 * connection types send the whole FULLHTTP.BIN image (names_bin) with the other files and maps empty.
 *
 * @param client - DKS Cloud SOAP client instance.
 * @param request - `SessionParams` value.
 * @param [options] - Options object.
 * @param [options.files] - Map of board filenames to binary buffers.
 * @param [options.maps] - Maps.
 * @param [options.oldSendStamp] - Old send stamp.
 * @param [options.onStatus] - Callback receiving progress lines.
 * @param [options.waitOptions] - Wait options.
 * @param [options.attempts] - Attempts.
 * @param [options.retryMs] - Retry ms.
 * @param [options.connType] - The gate's connection type.
 * @param [options.startSession] - How the session is opened (default StartSessionSeries30).
 * @returns Promise resolving to `{ sessionId: string; status: string }`.
 * @throws Error when validation or the underlying operation fails.
 */
export async function pushToGate(client: Client, request: SessionParams, {
  files, maps, oldSendStamp = '', onStatus = () => {}, waitOptions, attempts = 1, retryMs = 1000, connType,
  startSession = startSessionSeries30,
}: PushToGateOptions = {}): Promise<{ sessionId: string; status: string }> {
  if (!files || !PULL_FILES.residents.every((resident) => Buffer.isBuffer(files[resident]))) {
    throw new Error(`A send needs ${PULL_FILES.residents.join(', ')}`);
  }
  const meta = metaOf(connType);
  const fullImage = meta.fullImageSync
    ? packFullHttpBin(files as { 'names.bin': Buffer; 'phone.bin': Buffer; 'cards.bin': Buffer })
    : undefined;
  // The DKS server's answer to a stamp the board no longer holds is not known, so a failure only names the likely cause.
  const failure = (text: string) => new Error(oldSendStamp ? `${text}. ${STAMP_FAILURE_HINT}` : text);
  const sessionId = await openSession(client, request, startSession);
  onStatus(`Session ${sessionId}`);
  let failed = true;
  try {
    let reply: string;
    for (let i = 1; ; i++) {
      try {
        reply = String(await client.sendResidentData(sessionId, fullImage
          ? { files: { 'names.bin': fullImage }, maps: {}, oldSendStamp, fullImage }
          : { files, maps, oldSendStamp }));
        onStatus(`SendResidentData reply: ${reply}`);
        if (sendAccepted(reply)) break;
        if (i >= attempts || !isTransientDksReply(reply)) {
          throw failure(`SendResidentData not accepted after ${i} ${i === 1 ? 'try' : 'tries'}: ${reply}`);
        }
      } catch (err) {
        if (i >= attempts || !isTransientDksError(err)) throw err;
        reply = (err as Error).message;
        onStatus(`SendResidentData failed: ${reply}`);
      }
      await new Promise((resolve) => setTimeout(resolve, retryMs));
    }
    const { status, success } = await client.waitForSession(sessionId,
      { timeoutMs: meta.sessionTimeoutMinutes * 60_000, ...waitOptions, onStatus });
    if (!success) throw failure(`Session finished without success: ${status}`);
    failed = false;
    return { sessionId, status };
  } finally {
    await closeSession(client, sessionId, failed, onStatus);
  }
}

/** GetRelays reply: 19 characters, one per relay 0-18 ('0' off, '1' on, '2' unknown), or "Error: ...". */
const RELAY_COUNT = SERIES30_MAX_RELAYS;
const RELAY_STATES: Record<string, string> = { 0: 'Off', 1: 'On', 2: 'Unknown' };

/**
 * Parse relay status.
 *
 * @param reply - Fastify reply object.
 * @returns `RelayStatus[]` result.
 * @throws Error when validation or the underlying operation fails.
 */
export function parseRelayStatus(reply: unknown): RelayStatus[] {
  const text = String(reply).trim();
  if (text.startsWith('Error:')) throw new Error(`GetRelays: ${text}`);
  if (text.length !== RELAY_COUNT) {
    throw new Error(`GetRelays: Error: String is ${text.length} bytes, should be ${RELAY_COUNT}.`);
  }
  return [...text].map((code, relay) => ({ relay, code, state: RELAY_STATES[code] || `Code ${code}` }));
}

/**
 * The DKS user id for relay calls, after checking the credentials are complete and the gate is reached through DKS
 * Cloud (what: 'check' or 'control', for the message). The connection type picks the communication type ("/cellular" or
 * "/client"); IM Server Modem has no live relays (409).
 *
 * @param options - Options object.
 * @param options.user - Local account username (or actor name for audit logs).
 * @param options.password - Plain-text password.
 * @param options.phoneNumber - Gate system phone number (digits or formatted).
 * @param options.masterCode - 4-digit gate master code.
 * @param [options.comType] - Com type (from connType when not given).
 * @param [options.connType] - The gate's connection type (DKS Cellular when not given).
 * @param what - 'check' or 'control', for the message.
 * @returns `string` result.
 * @throws Error when validation or the underlying operation fails.
 */
function relayUserId({ user, password, phoneNumber, masterCode, comType, connType }: RelayCredentials, what: string): string {
  const meta = metaOf(connType);
  if (!meta.supportsLiveRelays) throw httpError(liveRelaysUnsupportedMessage(connType, 'series30'), 409);
  comType ??= meta.relayComType!;
  for (const [key, value] of Object.entries({ user, password, phoneNumber, masterCode })) {
    if (!value) throw new Error(`Missing ${key}`);
  }
  if (!CLOUD_COM_TYPES.includes(comType)) throw new Error(`Relay ${what} through DKS Cloud needs a DKS communication type, not "${comType}"`);
  return `${user}${comType === 'DKS Cellular' ? '/cellular' : '/client'}`;
}

/**
 * Instant relay status check (no session, nothing is changed on the gate).
 *
 * @param client - DKS Cloud SOAP client instance.
 * @param cred - `RelayCredentials` value.
 * @returns Promise resolving to `RelayStatus[]`.
 */
export async function checkRelays(client: Pick<Client, 'getRelays'>, cred: RelayCredentials): Promise<RelayStatus[]> {
  return parseRelayStatus(await client.getRelays(relayUserId(cred, 'check'), cred.password, cred.phoneNumber, cred.masterCode));
}

/**
 * Live relay control (SetRelays). `desired` maps a relay index (0-18) to a boolean (true = Active/Hold = gate held open).
 * Reads the current state first and echoes every untouched relay unchanged, so only the named relays move.
 * Returns { before, settings, reply, after }. A no-op (desired matching current) is a safe way to confirm the format.
 *
 * @param client - DKS Cloud SOAP client instance.
 * @param cred - `RelayCredentials` value.
 * @param desired - Map of relay numbers to desired active state (`true` = held open).
 * @returns Promise resolving to `{ before: RelayStatus[]; settings: string; reply: string; after: RelayStatus[] }`.
 * @throws Error when validation or the underlying operation fails.
 */
export async function controlRelays(
  client: Pick<Client, 'getRelays' | 'setRelays'>,
  cred: RelayCredentials,
  desired: Record<number, boolean>,
  options: ControlRelaysOptions = {},
): Promise<{ before: RelayStatus[]; settings: string; reply: string; after: RelayStatus[] }> {
  const { password, phoneNumber, masterCode } = cred;
  const userId = relayUserId(cred, 'control');
  const { knownCurrent, verifyAfter = true } = options;
  const before = knownCurrent
    ? knownCurrent.map((relay) => ({ ...relay }))
    : parseRelayStatus(await client.getRelays(userId, password, phoneNumber, masterCode));
  if (before.length !== RELAY_COUNT) {
    throw new Error(`GetRelays: Error: String is ${before.length} bytes, should be ${RELAY_COUNT}.`);
  }
  /**
   * SetRelays wants a 20-char Settings string: a leading mode letter + 19 relay states (DoorKing32 FUN_004f3dd0).
   * The mode letter (FUN_004f1c20) depends on which relay banks change vs the current state: positions 3-10 and 11-18.
   *   both banks unchanged -> M ; only 3-10 changed -> R ; only 11-18 changed -> P ; both changed -> T.
   * FUN_004f1c20 compares the banks as they are: a relay left alone keeps its code (also '2') on both sides, so it
   * never counts as a change. States are the desired 19 chars; '2' (unknown) is sent as '0' (FUN_004f3c40 replaces
   * '2' with '0').
   */
  const cur = before.map((relay) => relay.code).join('');
  const wanted = before.map((relay) => (relay.relay in desired ? (desired[relay.relay] ? '1' : '0') : relay.code)).join('');
  const des = wanted.replaceAll('2', '0');
  const settings = relayCommandLetter(cur, wanted) + des;
  /** DKS reaching the gate over cellular can time out; retry the same (idempotent) command a few times. */
  const { attempts = 4, retryMs = 2500, onStatus = () => {} } = cred;
  let reply: string;
  for (let i = 1; ; i++) {
    reply = String(await client.setRelays(userId, password, phoneNumber, masterCode, settings)).trim();
    if (!/^error/i.test(reply)) break;
    onStatus(`SetRelays attempt ${i}: ${reply}`);
    if (i >= attempts) throw new Error(`SetRelays failed after ${i} tries: ${reply}`);
    await new Promise((resolve) => setTimeout(resolve, retryMs));
  }
  const after = verifyAfter
    ? parseRelayStatus(await client.getRelays(userId, password, phoneNumber, masterCode))
    : parseRelayStatus(wanted);
  return { before, settings, reply, after };
}
