/**
 * @module src/gate-pull
 *
 * Gate sessions through DKS Cloud: start a session, request transactions or resident data (or send resident
 * data), wait for the gate to finish, download the files and always end the session.
 */
import { setTimeout as sleep } from 'node:timers/promises';
import {
  isTransientDksError,
  isTransientDksReply,
  type DksCloudClient,
  type Session1812Params,
  type SessionSeries30Params,
  type SessionSeries4eParams,
} from './dks-cloud.ts';
import {
  ALLOW_TT_OFFSET,
  DATA1812_FILE,
  decode1812RelayBytes,
  EMAIL_DSBL_OFFSET,
  EMAIL_SMTP_OFFSET,
  EMAIL_TEXT_SIZE,
  readAscii1812,
  SERIES1812_BUILT_IN_RELAYS,
  SERIES1812_ENTRY_CODE_DIGITS,
  SERIES1812_IMAGE_SIZE,
  SERIES1812_MAX_RELAYS,
} from './board-1812.ts';
import {
  FULLHTTP_SIZE,
  isBlankStampPair,
  packFullHttpBin,
  readDownloadStamps,
  unpackFullHttpBin,
} from './board-files.ts';
import { httpError, LIVE_RELAYS_UNAVAILABLE, liveRelaysError } from './errors.ts';
import {
  applyBoardProfile,
  familyLabel,
  profileRules,
  profileUnsupportedMessage,
  removedBy,
} from './board-profiles.ts';
import { pad2 } from './shared.ts';
import { relayCommandLetter } from '@rouing/doorking-protocol/series30';
import { SERIAL_BAUDS } from './transports/link-target.ts';
import {
  CONN_TYPES,
  isClientConnType,
  isSoapConnType,
  type AreaCodeMode,
  type BoardModel,
  type BoardRevision,
  type ConnType,
  type GateCapabilities,
  type MemPlus,
  type SystemFamily,
} from './types.ts';

export { isClientConnType };

export const SERIES30_CONN_TYPES: readonly ConnType[] = [...CONN_TYPES];
export const SERIES1812_CONN_TYPES: readonly ConnType[] = [
  'dks_cellular',
  'im_server_modem',
  'network_tcp',
  'rs232',
  'local_serial',
];
/** Series 4E boards have no TCP/IP link: IM Server Modem through DKS Cloud, RS-232 Direct or Web Serial only. */
export const SERIES4E_CONN_TYPES: readonly ConnType[] = [
  'im_server_modem',
  'rs232',
  'local_serial',
];
export const SERIES30_IMAGE_SIZE = FULLHTTP_SIZE;
export const SERIES30_MAX_RELAYS = 19;
export const SERIES30_BUILT_IN_RELAYS = 3;
export const SERIES30_ENTRY_CODE_DIGITS = 4;

const FAMILY_MAX_RELAYS: Record<SystemFamily, number> = {
  series30: SERIES30_MAX_RELAYS,
  series4e: SERIES30_MAX_RELAYS,
  series1812: SERIES1812_MAX_RELAYS,
};

const FAMILY_AREA_CODE_MODES: Record<SystemFamily, readonly AreaCodeMode[]> = {
  series30: [10, 255],
  series4e: [10],
  series1812: [],
};

const FAMILY_SUPPORTS_MEM_PLUS: Record<SystemFamily, boolean> = {
  series30: false,
  series4e: true,
  series1812: false,
};

/**
 * Maximum hardware relay count of a gate family (`19` for Series 30 and Series 4E, `8` for 1812), whatever the board
 * profile offers: it bounds relay numbers that must stay valid when a profile stops offering the relay.
 */
export function maxRelaysForFamily(systemFamily: SystemFamily): number {
  return FAMILY_MAX_RELAYS[systemFamily];
}

// Whether a hardware family supports MemPLUS independent of connection type.
export const familySupportsMemPlus = (systemFamily: SystemFamily): boolean =>
  FAMILY_SUPPORTS_MEM_PLUS[systemFamily];

// Area-code modes supported by a hardware family independent of connection type.
export const familyAreaCodeModes = (systemFamily: SystemFamily): AreaCodeMode[] => [
  ...FAMILY_AREA_CODE_MODES[systemFamily],
];

// Connection types allowed for a hardware family independent of a specific gate row.
export const familyAllowedConnTypes = (systemFamily: SystemFamily): ConnType[] => [
  ...FAMILY_CAPABILITIES[systemFamily].connTypes,
];

export type PullKind = 'transactions' | 'residents';
type Client = Pick<
  DksCloudClient,
  | 'startSessionSeries30'
  | 'startSessionSeries4e'
  | 'receiveTransactionData'
  | 'receiveResidentData'
  | 'waitForSession'
  | 'getDataFile'
  | 'endSession'
  | 'sendResidentData'
  | 'getRelays'
  | 'setRelays'
> &
  Partial<Pick<DksCloudClient, 'cancelSession'>>;

type Client1812 = Pick<
  DksCloudClient,
  | 'startSessionSystem1812'
  | 'startSessionSystem1812Cell'
  | 'receiveTransactionData'
  | 'receiveResidentData'
  | 'waitForSession'
  | 'getDataFile'
  | 'endSession'
  | 'send1812'
  | 'getRelays1812'
  | 'setRelays1812'
> &
  Partial<Pick<DksCloudClient, 'cancelSession'>>;

/** What a session is started with: the StartSessionSeries30 parameters, and the MemPLUS flag StartSessionSeries4e also sends. */
export type SessionParams = SessionSeries30Params & { memPlus?: MemPlus };
/**
 * How the DKS Cloud session of a pull or send is opened: the SOAP operation, which is the one called, and its parameters
 * built from the request. A family's transport factory may give its own.
 */
export type StartSession =
  | { operation: 'StartSessionSeries30'; params(request: SessionParams): SessionSeries30Params }
  | { operation: 'StartSessionSeries4e'; params(request: SessionParams): SessionSeries4eParams };
const startSessionSeries30: StartSession = {
  operation: 'StartSessionSeries30',
  params: (request) => request,
};

/**
 * Starts a session and checks the id it answers. A refusal names the SOAP operation of `startSession`.
 *
 * @param client - DKS Cloud SOAP client instance.
 * @param request - `SessionParams` value.
 * @param startSession - The operation to open the session with.
 * @returns Promise resolving to the session id.
 * @throws Error when the reply is not a session id.
 */
async function openSession(
  client: Client,
  request: SessionParams,
  startSession: StartSession,
): Promise<string> {
  const freshRequest: SessionParams = { ...request, userTime: new Date().toLocaleString('en-US') };
  const reply =
    startSession.operation === 'StartSessionSeries4e'
      ? client.startSessionSeries4e(startSession.params(freshRequest))
      : client.startSessionSeries30(startSession.params(freshRequest));
  const sessionId = String(await reply).trim();
  if (!sessionId || /error|fail|invalid/i.test(sessionId))
    throw new Error(`${startSession.operation}: ${sessionId}`);
  return sessionId;
}

/** How each connection type talks to the gate (DoorKing32's communication types + browser Web Serial). */
export const CONN_TYPE_META = {
  dks_cellular: {
    label: 'DKS Cellular',
    isClientMode: false,
    supportsLiveRelays: true,
    fullImageSync: false,
    incrementalTransactions: false,
    serverInitiated: true,
    defaultDialDelay: '3',
    sessionTimeoutMinutes: 15,
    relayComType: 'DKS Cellular' as const,
  },
  dks_data_ip: {
    label: 'DKS Data over IP',
    isClientMode: true,
    supportsLiveRelays: true,
    fullImageSync: true,
    incrementalTransactions: false,
    serverInitiated: true,
    defaultDialDelay: '3',
    sessionTimeoutMinutes: 15,
    relayComType: 'DKS Data over IP' as const,
  },
  dks_voip: {
    label: 'DKS VoIP Voice + Data',
    isClientMode: true,
    supportsLiveRelays: true,
    fullImageSync: true,
    incrementalTransactions: false,
    serverInitiated: true,
    defaultDialDelay: '3',
    sessionTimeoutMinutes: 15,
    relayComType: 'DKS VoIP Voice + Data' as const,
  },
  im_server_modem: {
    label: 'IM Server Modem',
    isClientMode: false,
    supportsLiveRelays: false,
    fullImageSync: false,
    incrementalTransactions: true,
    serverInitiated: true,
    defaultDialDelay: '20',
    sessionTimeoutMinutes: 20,
    relayComType: null,
  },
  // Direct links (Series-30 raw stream from this server, see src/transports); the SOAP-only fields do not apply.
  network_tcp: {
    label: 'Network (TCP)',
    isClientMode: false,
    supportsLiveRelays: true,
    fullImageSync: true,
    incrementalTransactions: false,
    serverInitiated: true,
    defaultDialDelay: '3',
    sessionTimeoutMinutes: 15,
    relayComType: null,
  },
  rs232: {
    label: 'RS-232 Direct',
    isClientMode: false,
    supportsLiveRelays: true,
    fullImageSync: true,
    incrementalTransactions: false,
    serverInitiated: true,
    defaultDialDelay: '3',
    sessionTimeoutMinutes: 15,
    relayComType: null,
  },
  serial_bridge: {
    label: 'Serial Bridge',
    isClientMode: false,
    supportsLiveRelays: true,
    fullImageSync: true,
    incrementalTransactions: false,
    serverInitiated: true,
    defaultDialDelay: '3',
    sessionTimeoutMinutes: 15,
    relayComType: null,
  },
  // Client-bridged RS-232 over browser Web Serial API (no server-initiated transfers).
  local_serial: {
    label: 'Local RS-232 (Web Serial)',
    isClientMode: false,
    supportsLiveRelays: false,
    fullImageSync: true,
    incrementalTransactions: false,
    serverInitiated: false,
    defaultDialDelay: '3',
    sessionTimeoutMinutes: 15,
    relayComType: null,
  },
} as const satisfies Record<
  ConnType,
  {
    label: string;
    isClientMode: boolean;
    supportsLiveRelays: boolean;
    fullImageSync: boolean;
    incrementalTransactions: boolean;
    serverInitiated: boolean;
    defaultDialDelay: string;
    sessionTimeoutMinutes: number;
    relayComType: string | null;
  }
>;

/**
 * The non-IP DKS Cloud links: they carry names.bin as its own file (63,104 bytes in 10-area-code mode, as DoorKing32
 * sends it), send change maps and carry OldSendStamp.
 */
export const NON_IP_DKS_CONN_TYPES: readonly ConnType[] = ['dks_cellular', 'im_server_modem'];

export const LIVE_RELAYS_UNSUPPORTED =
  'Live relay control is not supported for IM Server Modem connections.';
export const LOCAL_SERIAL_ONLY =
  'This gate uses Local RS-232 (Web Serial). Connect from a desktop Chrome or Edge browser with a USB-to-RS-232 adapter to sync or test relays.';

const LIVE_RELAYS_UNSUPPORTED_BY_FAMILY: Record<
  SystemFamily,
  (connType: ConnType | null | undefined) => string
> = {
  series30: (connType) =>
    isClientConnType(connType)
      ? 'Server-side live relays are not available for Local RS-232 gates. Plug in via Web Serial from a desktop browser to test relays on-site.'
      : LIVE_RELAYS_UNSUPPORTED,
  series4e: () => 'Live relay control is not supported on Series 4E gates.',
  series1812: (connType) => {
    if (isClientConnType(connType))
      return 'Live relay control is not supported over Local RS-232 (Web Serial) for DoorKing 1812 gates.';
    if (connType === 'rs232') {
      return 'Live relay control is not supported over RS-232 Direct for DoorKing 1812 gates. Use DKS Cellular or Network (TCP) for live relays.';
    }
    return LIVE_RELAYS_UNSUPPORTED;
  },
};

/** Returns the appropriate 409 message when server-side live relays are not supported for a gate's family & connection type. */
export function liveRelaysUnsupportedMessage(
  connType: ConnType | null | undefined,
  systemFamily: SystemFamily,
): string {
  return LIVE_RELAYS_UNSUPPORTED_BY_FAMILY[systemFamily](connType);
}

/** A gate as the relay refusal texts read it: its connection, family and board profile (an omitted input is Not set). */
interface ProfiledGate {
  connType?: ConnType | null;
  systemFamily: SystemFamily;
  boardModel?: BoardModel | null;
  boardRevision?: BoardRevision | null;
  memPlus?: MemPlus | null;
}

/**
 * The 409 text for a gate without live relays: the board revision it needs when the profile took them away, otherwise
 * the text for its family and connection type.
 *
 * @param gate - The gate.
 * @param caps - The capabilities that refused (profiled or base).
 * @returns The text of the refusal.
 */
export function liveRelaysRefusal(
  gate: ProfiledGate,
  caps: Pick<GateCapabilities, 'liveRelaysReason'>,
): string {
  return caps.liveRelaysReason === 'boardRevision'
    ? profileUnsupportedMessage(gate, 'liveRelays')
    : liveRelaysUnsupportedMessage(gate.connType, gate.systemFamily);
}

// Builds the standard 409 reply tuple when live relays are unavailable for a gate.
export function liveRelaysReply(
  gate: ProfiledGate,
  caps: Pick<GateCapabilities, 'liveRelaysReason'>,
): [409, { error: string; code: typeof LIVE_RELAYS_UNAVAILABLE; reason: string }] {
  return [
    409,
    {
      error: liveRelaysRefusal(gate, caps),
      code: LIVE_RELAYS_UNAVAILABLE,
      reason: caps.liveRelaysReason ?? 'connection',
    },
  ];
}

/**
 * The 409 text for a gate without the Web Serial relay test: the sentence of liveRelaysRefusal when the board revision
 * took it away, otherwise the family's.
 *
 * @param gate - The gate.
 * @returns The text of the refusal.
 */
export function localRelaysRefusal(gate: ProfiledGate): string {
  const inputs = {
    boardModel: gate.boardModel ?? null,
    boardRevision: gate.boardRevision ?? null,
    memPlus: gate.memPlus ?? null,
  };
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
    throw httpError(
      'Connection type must be dks_cellular, dks_data_ip, dks_voip, im_server_modem, network_tcp, rs232, serial_bridge, or local_serial',
      400,
    );
  }
  return value as ConnType;
}

const metaOf = (connType: ConnType) => CONN_TYPE_META[connType];

type FamilyCapabilities = Omit<
  GateCapabilities,
  'systemFamily' | 'liveRelays' | 'liveRelaysReason' | 'liveRelaysMessage' | 'allowedConnTypes'
>;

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
    areaCodeModes: familyAreaCodeModes('series30'),
    supportsOutsideLineDigit: true,
    supportsDownloadStamps: true,
    supportsMemPlus: familySupportsMemPlus('series30'),
    supportsRelay0: true,
    supportsCards: true,
    supportsSecurityLevels: true,
    supportsDkCloud: isSoapConnType(connType),
    supportsLocalSerialSend: true,
    serialBauds: [...SERIAL_BAUDS],
    localRelays: true,
    manualRelayRefreshOnly: false,
  };
}

const FAMILY_CAPABILITIES: Record<SystemFamily, FamilyCapabilitySet> = {
  series30: {
    connTypes: SERIES30_CONN_TYPES,
    liveRelaysOn: (connType) => metaOf(connType).supportsLiveRelays,
    values: series30Values,
  },
  // No Series 4E live or Web Serial relay path is known, so both stay off; APB editing is hidden until it is verified.
  series4e: {
    connTypes: SERIES4E_CONN_TYPES,
    liveRelaysOn: () => false,
    values: (connType) => ({
      ...series30Values(connType),
      supportsApb: false,
      areaCodeModes: familyAreaCodeModes('series4e'),
      supportsOutsideLineDigit: false,
      supportsMemPlus: familySupportsMemPlus('series4e'),
      supportsDkCloud: false,
      localRelays: false,
    }),
  },
  // Series 1812 holds one credential per slot (no cards.bin multi-card table) and has no security levels; device types
  // and numbers are covered by supportsDeviceTypes, and the flat-layout editors dispatch on the adapter layout.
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
      supportsCards: false,
      supportsSecurityLevels: false,
      supportsDkCloud: false,
      supportsLocalSerialSend: true,
      serialBauds: [...SERIAL_BAUDS],
      localRelays: false,
      manualRelayRefreshOnly: connType === 'network_tcp',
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
    connType: ConnType;
    systemFamily: SystemFamily;
    boardModel?: BoardModel | null;
    boardRevision?: BoardRevision | null;
    memPlus?: MemPlus | null;
    dkCloudEnabled?: boolean;
  },
  opts: { enable1812Writes: boolean },
): GateCapabilities {
  const family = FAMILY_CAPABILITIES[gate.systemFamily];
  const liveRelays = family.liveRelaysOn(gate.connType);
  const values = family.values(gate.connType, opts);
  const dkCloudActive = gate.dkCloudEnabled === true && values.supportsDkCloud;
  const base: GateCapabilities = {
    systemFamily: gate.systemFamily,
    liveRelays,
    ...(!liveRelays && {
      liveRelaysReason: family.connTypes.some((connType) => family.liveRelaysOn(connType))
        ? ('connection' as const)
        : ('family' as const),
    }),
    ...values,
    ...(dkCloudActive && {
      supportsDirDigits: false,
      supportsLocalSerialSend: false,
    }),
    allowedConnTypes: [...family.connTypes],
  };
  const inputs = {
    boardModel: gate.boardModel ?? null,
    boardRevision: gate.boardRevision ?? null,
    memPlus: gate.memPlus ?? null,
  };
  const profiled = applyBoardProfile(
    base,
    profileRules(gate.systemFamily, inputs.boardModel),
    inputs,
  );
  return {
    ...profiled,
    liveRelaysMessage: profiled.liveRelays ? null : liveRelaysRefusal(gate, profiled),
  };
}

type WaitOptions = Parameters<DksCloudClient['waitForSession']>[1];
type OnStatus = (status: string) => void;

/**
 * The gate's settings a session is started with (blank or missing ones take GATE_DEFAULTS), its DKS login, and for a
 * send the resident counts.
 */
export type SessionOptions = Partial<Record<keyof typeof GATE_DEFAULTS, string | undefined>> & {
  user?: string;
  password?: string;
  masterCode?: string;
  phoneNumber?: string;
  residentCounts?: number[];
  connType?: ConnType;
  memPlus?: MemPlus;
};

interface RelayStatus {
  relay: number;
  code: string;
  state: string;
}

interface ControlRelaysOptions {
  knownCurrent?: RelayStatus[];
  verifyAfter?: boolean;
  beforeOpenDispatch?: () => void;
}

interface RelayCredentials {
  user?: string;
  password?: string;
  phoneNumber?: string;
  masterCode?: string;
  comType?: string;
  connType: ConnType;
  systemFamily?: SystemFamily;
  attempts?: number;
  retryMs?: number;
  onStatus?: OnStatus;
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
const COM_TYPES = [
  'DKS Cellular',
  'DKS Data over IP',
  'DKS VoIP Voice + Data',
  'IM Server Modem',
  'Modem-to-Modem',
  'Network',
  'RS232',
  'Diagnostics',
];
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
  if (
    !Array.isArray(residentCounts) ||
    residentCounts.length !== 2 ||
    !residentCounts.every(Number.isInteger)
  ) {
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
export function buildSessionRequest(
  what: string,
  options: SessionOptions & { connType: ConnType },
): SessionParams & { userId: string } {
  if (!PULL_FILES[what as PullKind] && what !== 'send')
    throw new Error('what must be "transactions", "residents" or "send"');
  for (const k of ['user', 'password', 'masterCode', 'phoneNumber'] as const) {
    if (!options[k]) throw new Error(`Missing ${k}`);
  }
  const meta = metaOf(options.connType);
  const given = Object.fromEntries(
    Object.entries(options)
      .filter(([k, v]) => k !== 'connType' && v !== null && v !== undefined && v !== '')
      .map(([k, v]) => [k, String(v)]),
  );
  const gate: Record<string, string> = {
    ...GATE_DEFAULTS,
    dialDelay: meta.defaultDialDelay,
    ...given,
  };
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
async function closeSession(
  client: Pick<DksCloudClient, 'endSession'> & Partial<Pick<DksCloudClient, 'cancelSession'>>,
  sessionId: string,
  failed: boolean,
  onStatus: OnStatus,
): Promise<void> {
  if (failed && client.cancelSession) {
    onStatus(
      `CancelSession: ${await client.cancelSession(sessionId).catch((error: Error) => error.message)}`,
    );
  }
  onStatus(
    `EndSession: ${await client.endSession(sessionId).catch((error: Error) => error.message)}`,
  );
}

/** How a pull runs: the transaction marker, progress callback, wait settings and connection type. */
interface PullFromGateOptions {
  marker?: string;
  transactionBytes?: string;
  onStatus?: OnStatus;
  waitOptions?: WaitOptions;
  connType: ConnType;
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
  client: Client,
  what: PullKind,
  request: SessionParams,
  {
    marker = ZERO_MARKER,
    transactionBytes,
    onStatus = () => {},
    waitOptions,
    connType,
    startSession = startSessionSeries30,
  }: PullFromGateOptions,
): Promise<{ sessionId: string; status: string; files: Record<string, Buffer> }> {
  waitOptions?.signal?.throwIfAborted();
  const meta = metaOf(connType);
  const sessionId = await openSession(client, request, startSession);
  onStatus(`Session ${sessionId}`);
  let failed = true;
  try {
    const reply =
      what === 'transactions'
        ? await client.receiveTransactionData(sessionId, transactionBytes || marker)
        : await client.receiveResidentData(sessionId);
    onStatus(`Request reply: ${reply}`);
    const { status, success } = await client.waitForSession(sessionId, {
      timeoutMs: meta.sessionTimeoutMinutes * 60_000,
      ...waitOptions,
      onStatus,
    });
    if (!success) throw new Error(`Session finished without success: ${status}`);
    waitOptions?.signal?.throwIfAborted();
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
const sendAccepted = (reply: string): boolean =>
  !/Error/.test(reply) || /already in progress/.test(reply);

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
  files?: Record<string, Buffer>;
  maps?: Record<string, Buffer>;
  oldSendStamp?: string;
  onStatus?: OnStatus;
  waitOptions?: WaitOptions;
  attempts?: number;
  retryMs?: number;
  connType: ConnType;
  startSession?: StartSession;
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
export async function pushToGate(
  client: Client,
  request: SessionParams,
  {
    files,
    maps,
    oldSendStamp = '',
    onStatus = () => {},
    waitOptions,
    attempts = 1,
    retryMs = 1000,
    connType,
    startSession = startSessionSeries30,
  }: PushToGateOptions,
): Promise<{ sessionId: string; status: string }> {
  if (!files || !PULL_FILES.residents.every((resident) => Buffer.isBuffer(files[resident]))) {
    throw new Error(`A send needs ${PULL_FILES.residents.join(', ')}`);
  }
  const meta = metaOf(connType);
  const fullImage = meta.fullImageSync
    ? packFullHttpBin(files as { 'names.bin': Buffer; 'phone.bin': Buffer; 'cards.bin': Buffer })
    : undefined;
  // The DKS server's answer to a stamp the board no longer holds is not known, so a failure only names the likely cause.
  const failure = (text: string) =>
    new Error(oldSendStamp ? `${text}. ${STAMP_FAILURE_HINT}` : text);
  const sessionId = await openSession(client, request, startSession);
  onStatus(`Session ${sessionId}`);
  let failed = true;
  try {
    let reply: string;
    for (let i = 1; ; i++) {
      try {
        reply = String(
          await client.sendResidentData(
            sessionId,
            fullImage
              ? { files: { 'names.bin': fullImage }, maps: {}, oldSendStamp, fullImage }
              : { files, maps, oldSendStamp },
          ),
        );
        onStatus(`SendResidentData reply: ${reply}`);
        if (sendAccepted(reply)) break;
        if (i >= attempts || !isTransientDksReply(reply)) {
          throw failure(
            `SendResidentData not accepted after ${i} ${i === 1 ? 'try' : 'tries'}: ${reply}`,
          );
        }
      } catch (err) {
        if (i >= attempts || !isTransientDksError(err)) throw err;
        reply = (err as Error).message;
        onStatus(`SendResidentData failed: ${reply}`);
      }
      await new Promise((resolve) => setTimeout(resolve, retryMs));
    }
    const { status, success } = await client.waitForSession(sessionId, {
      timeoutMs: meta.sessionTimeoutMinutes * 60_000,
      ...waitOptions,
      onStatus,
    });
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
  return [...text].map((code, relay) => ({
    relay,
    code,
    state: RELAY_STATES[code] || `Code ${code}`,
  }));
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
function relayUserId(
  { user, password, phoneNumber, masterCode, comType, connType, systemFamily }: RelayCredentials,
  what: string,
): string {
  if (!systemFamily) throw new Error('relayUserId requires systemFamily');
  const meta = metaOf(connType);
  if (!meta.supportsLiveRelays)
    throw liveRelaysError(liveRelaysUnsupportedMessage(connType, systemFamily), 409);
  if (!comType) {
    if (!meta.relayComType)
      throw liveRelaysError(liveRelaysUnsupportedMessage(connType, systemFamily), 409);
    comType = meta.relayComType;
  }
  for (const [key, value] of Object.entries({ user, password, phoneNumber, masterCode })) {
    if (!value) throw new Error(`Missing ${key}`);
  }
  if (!CLOUD_COM_TYPES.includes(comType))
    throw new Error(
      `Relay ${what} through DKS Cloud needs a DKS communication type, not "${comType}"`,
    );
  return `${user}${comType === 'DKS Cellular' ? '/cellular' : '/client'}`;
}

/**
 * Instant relay status check (no session, nothing is changed on the gate).
 *
 * @param client - DKS Cloud SOAP client instance.
 * @param cred - `RelayCredentials` value.
 * @returns Promise resolving to `RelayStatus[]`.
 */
export async function checkRelays(
  client: Pick<Client, 'getRelays'>,
  cred: RelayCredentials,
): Promise<RelayStatus[]> {
  return parseRelayStatus(
    await client.getRelays(
      relayUserId(cred, 'check'),
      cred.password,
      cred.phoneNumber,
      cred.masterCode,
    ),
  );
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
  const { knownCurrent, verifyAfter = true, beforeOpenDispatch } = options;
  const before = knownCurrent
    ? knownCurrent.map((relay) => ({ ...relay }))
    : parseRelayStatus(await client.getRelays(userId, password, phoneNumber, masterCode));
  if (before.length !== RELAY_COUNT) {
    throw new Error(
      `GetRelays: Error: String is ${before.length} bytes, should be ${RELAY_COUNT}.`,
    );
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
  const wanted = before
    .map((relay) => (relay.relay in desired ? (desired[relay.relay] ? '1' : '0') : relay.code))
    .join('');
  const des = wanted.replaceAll('2', '0');
  const settings = relayCommandLetter(cur, wanted) + des;
  /** DKS reaching the gate over cellular can time out; retry the same (idempotent) command a few times. */
  const { attempts = 4, retryMs = 2500, onStatus = () => {} } = cred;
  const isOpening = Object.values(desired).some(Boolean);
  let reply: string;
  for (let i = 1; ; i++) {
    if (isOpening) beforeOpenDispatch?.();
    reply = String(
      await client.setRelays(userId, password, phoneNumber, masterCode, settings),
    ).trim();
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

const CTIME_DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const;
const CTIME_MONTHS = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
] as const;

// Formats a Date like C `ctime()` without the trailing newline (e.g. "Sat Dec  5 12:34:56 2026").
export function formatCtime(date: Date = new Date()): string {
  const day = CTIME_DAYS[date.getDay()];
  const month = CTIME_MONTHS[date.getMonth()];
  const dom = String(date.getDate()).padStart(2, ' ');
  const time = [date.getHours(), date.getMinutes(), date.getSeconds()].map(pad2).join(':');
  return `${day} ${month} ${dom} ${time} ${date.getFullYear()}`;
}

// Formats a 4-digit 1812 master code (`^\d{4}$`, matching checkMasterCode) as an unpadded decimal string (`_itoa(code, 10)`).
function formatMasterCode1812(raw: unknown): string {
  const text = typeof raw === 'string' || typeof raw === 'number' ? String(raw).trim() : '';
  if (!/^\d{4}$/.test(text)) throw httpError('Master code must be 4 digits', 400);
  return String(parseInt(text, 10));
}

export interface ModelNumber1812State {
  dns2?: string;
  smtp?: string;
  emailDsbl?: string | number;
  allowTT?: number | boolean;
  setClock?: boolean;
}

// Builds the 8-char 1812 ModelNumber string: "012AA000" on Receive, or [5..7] flags on Send per FUN_004e1c10.
// In data1812.bin, 0x17BF === 0x00 means email enabled (Access DB EmailDsbl !== '0') and 0x01/0xFF means disabled
// (verified 2026-12-19: FUN_004944cc .text:0049637e..004963b8 and FUN_0049cb60). data1812.bin has no DNS2 field,
// so [5] is always '0' when built from a raw board image.
export function build1812ModelNumber(
  state: ModelNumber1812State | Buffer = {},
  { send = false, setClock = true }: { send?: boolean; setClock?: boolean } = {},
): string {
  if (!send) return '012AA000';
  const fromBuf = Buffer.isBuffer(state);
  const dns2 = fromBuf ? '' : (state.dns2 ?? '');
  const smtp = fromBuf
    ? readAscii1812(state, EMAIL_SMTP_OFFSET, EMAIL_TEXT_SIZE)
    : (state.smtp ?? '');
  const emailEnabled = fromBuf
    ? state[EMAIL_DSBL_OFFSET] === 0x00
    : String(state.emailDsbl ?? '') !== '0';
  const allowTT = fromBuf ? (state[ALLOW_TT_OFFSET] === 0 ? 0 : 1) : state.allowTT;
  const clockFlag = fromBuf ? setClock : (state.setClock ?? setClock);

  const f5 = dns2 !== '' && !dns2.includes('.') && emailEnabled ? '1' : '0';
  let f6 = smtp !== '' && smtp.includes('192.168.') && emailEnabled ? '1' : '0';
  if (allowTT === 0 || allowTT === false) f6 = f6 === '1' ? '3' : '2';
  const f7 = clockFlag ? '1' : '0';
  return `012AA${f5}${f6}${f7}`;
}

export interface Session1812Options {
  user?: string;
  password?: string;
  masterCode?: string | number;
  phoneNumber?: string;
  connType?: ConnType;
  numberRings?: number;
  now?: Date;
  modelState?: ModelNumber1812State | Buffer;
  setClock?: boolean;
}

// Builds Session1812Params (raw UserID, unpadded decimal MasterCode, ctime UserTime without newline, DialDelay = 3*rings+8 on modem).
export function buildSession1812Request(
  what: string,
  options: Session1812Options,
): Session1812Params {
  if (!PULL_FILES[what as PullKind] && what !== 'send')
    throw new Error('what must be "transactions", "residents" or "send"');
  for (const key of ['user', 'password', 'masterCode', 'phoneNumber'] as const) {
    if (options[key] === undefined || options[key] === null || options[key] === '')
      throw new Error(`Missing ${key}`);
  }
  const numberRings = options.numberRings ?? 3;
  const isModem = options.connType === 'im_server_modem';
  return {
    userId: options.user,
    password: options.password,
    userTime: formatCtime(options.now),
    ...(isModem && { dialDelay: String(3 * numberRings + 8) }),
    masterCode: formatMasterCode1812(options.masterCode),
    modelNumber: build1812ModelNumber(options.modelState, {
      send: what === 'send',
      setClock: options.setClock,
    }),
    phoneNumber: options.phoneNumber,
  };
}

// Starts a 1812 DKS Cloud session using StartSessionSystem1812 (modem) or StartSessionSystem1812Cell (cellular).
async function openSession1812(
  client: Client1812,
  request: Session1812Params,
  connType: ConnType,
): Promise<string> {
  const freshRequest: Session1812Params = { ...request, userTime: formatCtime(new Date()) };
  const isModem = connType === 'im_server_modem';
  const operation = isModem ? 'StartSessionSystem1812' : 'StartSessionSystem1812Cell';
  const reply = isModem
    ? client.startSessionSystem1812(freshRequest)
    : client.startSessionSystem1812Cell(freshRequest);
  const sessionId = String(await reply).trim();
  if (!sessionId || /error|fail|invalid/i.test(sessionId))
    throw new Error(`${operation}: ${sessionId}`);
  return sessionId;
}

interface PullFromGate1812Options {
  onStatus?: OnStatus;
  waitOptions?: WaitOptions;
  connType: ConnType;
}

// Runs a DoorKing 1812 pull over DKS Cloud. Wire filenames are case-sensitive (`data1812.BIN` / `RCV_OUT.BIN`), mapped to lowercase cache keys.
export async function pullFromGate1812(
  client: Client1812,
  what: PullKind,
  request: Session1812Params,
  { onStatus = () => {}, waitOptions, connType }: PullFromGate1812Options,
): Promise<{ sessionId: string; status: string; files: Record<string, Buffer> }> {
  waitOptions?.signal?.throwIfAborted();
  const meta = metaOf(connType);
  const sessionId = await openSession1812(client, request, connType);
  onStatus(`Session ${sessionId}`);
  let failed = true;
  try {
    const reply =
      what === 'transactions'
        ? await client.receiveTransactionData(sessionId, '500')
        : await client.receiveResidentData(sessionId);
    onStatus(`Request reply: ${reply}`);
    const { status, success } = await client.waitForSession(sessionId, {
      timeoutMs: meta.sessionTimeoutMinutes * 60_000,
      ...waitOptions,
      onStatus,
    });
    if (!success) throw new Error(`Session finished without success: ${status}`);
    waitOptions?.signal?.throwIfAborted();
    const files: Record<string, Buffer> =
      what === 'transactions'
        ? { 'rcv_out.bin': await client.getDataFile(sessionId, 'RCV_OUT.BIN') }
        : { [DATA1812_FILE]: await client.getDataFile(sessionId, 'data1812.BIN') };
    failed = false;
    return { sessionId, status, files };
  } finally {
    await closeSession(client, sessionId, failed, onStatus);
  }
}

interface PushToGate1812Options {
  files?: Record<string, Buffer>;
  enable1812Writes?: boolean;
  onStatus?: OnStatus;
  waitOptions?: WaitOptions;
  attempts?: number;
  retryMs?: number;
  connType: ConnType;
}

export const WRITES_1812_DISABLED_MESSAGE =
  'Flash writes are disabled for Series 1812 gates until hardware verification is complete (enable dks.enable1812Writes).';

// Fails closed with HTTP 409 unless Series 1812 flash writes are explicitly enabled.
export function assert1812WritesEnabled(enabled: boolean): void {
  if (!enabled) throw httpError(WRITES_1812_DISABLED_MESSAGE, 409);
}

// Sends a 6,144-byte data1812.bin image over DKS Cloud (`Send1812`). Fails closed with HTTP 409 unless `enable1812Writes` is true.
export async function pushToGate1812(
  client: Client1812,
  request: Session1812Params,
  {
    files,
    enable1812Writes = false,
    onStatus = () => {},
    waitOptions,
    attempts = 1,
    retryMs = 1000,
    connType,
  }: PushToGate1812Options,
): Promise<{ sessionId: string; status: string }> {
  assert1812WritesEnabled(enable1812Writes);
  const image = files?.[DATA1812_FILE];
  if (!Buffer.isBuffer(image) || image.length !== SERIES1812_IMAGE_SIZE) {
    throw httpError(
      `${DATA1812_FILE} must be ${SERIES1812_IMAGE_SIZE} bytes (got ${image?.length ?? 'none'})`,
      400,
    );
  }
  const meta = metaOf(connType);
  const sessionId = await openSession1812(client, request, connType);
  onStatus(`Session ${sessionId}`);
  let failed = true;
  try {
    let reply: string;
    for (let i = 1; ; i++) {
      try {
        reply = String(await client.send1812(sessionId, image));
        onStatus(`Send1812 reply: ${reply}`);
        if (sendAccepted(reply)) break;
        if (i >= attempts || !isTransientDksReply(reply)) {
          throw new Error(
            `Send1812 not accepted after ${i} ${i === 1 ? 'try' : 'tries'}: ${reply}`,
          );
        }
      } catch (err) {
        if (i >= attempts || !isTransientDksError(err)) throw err;
        reply = (err as Error).message;
        onStatus(`Send1812 failed: ${reply}`);
      }
      await new Promise((resolve) => setTimeout(resolve, retryMs));
    }
    const { status, success } = await client.waitForSession(sessionId, {
      timeoutMs: meta.sessionTimeoutMinutes * 60_000,
      ...waitOptions,
      onStatus,
    });
    if (!success) throw new Error(`Session finished without success: ${status}`);
    failed = false;
    return { sessionId, status };
  } finally {
    await closeSession(client, sessionId, failed, onStatus);
  }
}

// Parses a GetRelays1812 reply (>= 12 chars, MSB-first stateByte at chars 8..9 and errorByte at 10..11).
export function parseRelayStatus1812(
  reply: unknown,
  maxRelays = SERIES1812_MAX_RELAYS,
): RelayStatus[] {
  if (typeof reply !== 'string' && typeof reply !== 'number')
    throw new Error('GetRelays1812: empty reply');
  const text = String(reply).trim();
  if (!text) throw new Error('GetRelays1812: empty reply');
  if (/error/i.test(text)) throw new Error(`GetRelays1812: ${text}`);
  if (text.length < 12) {
    throw new Error(`GetRelays1812: reply is ${text.length} chars, expected at least 12.`);
  }
  const hexSlice = text.slice(8, 12);
  if (!/^[0-9a-f]{4}$/i.test(hexSlice)) {
    throw new Error(`GetRelays1812: non-hex status bytes "${hexSlice}".`);
  }
  const stateByte = parseInt(text.slice(8, 10), 16);
  const errorByte = parseInt(text.slice(10, 12), 16);
  return decode1812RelayBytes(stateByte, errorByte, maxRelays).map(({ relay, code, state }) => ({
    relay,
    code,
    state,
  }));
}

const hex2 = (value: number): string => (value & 0xff).toString(16).padStart(2, '0');
const clampMaxRelays1812 = (maxRelays = SERIES1812_MAX_RELAYS): number =>
  Math.max(0, Math.min(SERIES1812_MAX_RELAYS, Math.floor(maxRelays)));

// Encodes SetRelays1812's 10-char lowercase hex Settings string bounded by `maxRelays`; returns null when both masks are 0.
export function buildSetRelays1812Settings(
  desired: Record<number, boolean>,
  maxRelays = SERIES1812_MAX_RELAYS,
): string | null {
  const limit = clampMaxRelays1812(maxRelays);
  let actMask = 0;
  let deactMask = 0;
  for (const [key, active] of Object.entries(desired)) {
    const relay = Number(key);
    if (!Number.isInteger(relay) || relay < 0 || relay >= limit) {
      throw httpError(`Relay ${key} is out of range for this gate (0..${limit - 1}).`, 400);
    }
    const bit = 0x80 >> relay;
    if (active) {
      actMask |= bit;
      continue;
    }
    deactMask |= bit;
  }
  if (actMask === 0 && deactMask === 0) return null;
  if (actMask !== 0 && deactMask === 0) return `01${hex2(actMask)}000000`;
  if (actMask === 0 && deactMask !== 0) return `00${hex2(deactMask)}000000`;
  return `01${hex2(actMask)}0100${hex2(deactMask)}`;
}

export interface Relay1812Credentials {
  user?: string;
  password?: string;
  phoneNumber?: string;
  masterCode?: string;
  maxRelays?: number;
  attempts?: number;
  retryMs?: number;
  onStatus?: OnStatus;
  sleep?: (ms: number) => Promise<void>;
}

function requireRelay1812Creds(cred: Relay1812Credentials): {
  userId: string;
  password: string;
  phoneNumber: string;
  masterCode: string;
} {
  for (const key of ['user', 'password', 'phoneNumber', 'masterCode'] as const) {
    if (cred[key] === undefined || cred[key] === null || cred[key] === '')
      throw new Error(`Missing ${key}`);
  }
  return {
    userId: String(cred.user),
    password: String(cred.password),
    phoneNumber: String(cred.phoneNumber),
    masterCode: formatMasterCode1812(cred.masterCode),
  };
}

const defaultRelaySleep = (ms: number): Promise<void> => sleep(ms);

// Retries a sessionless 1812 relay SOAP call on transient errors/replies (4 attempts, 2.5 s backoff by default).
// Reply classification runs outside try/catch so non-transient error replies fail immediately on attempt 1.
async function callRelay1812WithRetry<T>(
  operation: string,
  fn: () => Promise<T>,
  isErrorReply: (value: T) => boolean,
  isTransientReply: (value: T) => boolean,
  {
    attempts = 4,
    retryMs = 2500,
    onStatus = () => {},
    sleep = defaultRelaySleep,
    beforeAttempt,
  }: Pick<Relay1812Credentials, 'attempts' | 'retryMs' | 'onStatus' | 'sleep'> & {
    beforeAttempt?: () => void;
  },
): Promise<T> {
  for (let i = 1; ; i++) {
    beforeAttempt?.();
    let outcome: { ok: true; value: T } | { ok: false; reason: string };
    try {
      outcome = { ok: true, value: await fn() };
    } catch (err) {
      if (i >= attempts || !isTransientDksError(err)) throw err;
      outcome = { ok: false, reason: (err as Error).message };
    }
    if (outcome.ok && !isErrorReply(outcome.value)) return outcome.value;
    if (outcome.ok && !isTransientReply(outcome.value))
      throw new Error(`${operation}: ${String(outcome.value)}`);
    const reason = outcome.ok ? String(outcome.value) : outcome.reason;
    onStatus(`${operation} attempt ${i}: ${reason}`);
    if (i >= attempts) throw new Error(`${operation} failed after ${i} tries: ${reason}`);
    if (retryMs > 0) await sleep(retryMs);
  }
}

// Instant 1812 relay status check over DKS Cloud (no session; raw UserID, capitalised Password).
export async function checkRelays1812(
  client: Pick<Client1812, 'getRelays1812'>,
  cred: Relay1812Credentials,
): Promise<RelayStatus[]> {
  const { userId, password, phoneNumber, masterCode } = requireRelay1812Creds(cred);
  const reply = await callRelay1812WithRetry(
    'GetRelays1812',
    () => client.getRelays1812(userId, password, phoneNumber, masterCode),
    (text) => /error/i.test(String(text)),
    (text) => isTransientDksReply(String(text)),
    cred,
  );
  return parseRelayStatus1812(reply, cred.maxRelays);
}

// Sessionless 1812 live relay control (SetRelays1812). Bounds by cred.maxRelays, refuses Unknown ('2') relays with 502,
// transmits only relays whose state differs from before (NOOP when unchanged), and retries transient errors.
export async function controlRelays1812(
  client: Pick<Client1812, 'getRelays1812' | 'setRelays1812'>,
  cred: Relay1812Credentials,
  desired: Record<number, boolean>,
  options: ControlRelaysOptions = {},
): Promise<{ before: RelayStatus[]; settings: string; reply: string; after: RelayStatus[] }> {
  const { userId, password, phoneNumber, masterCode } = requireRelay1812Creds(cred);
  const limit = clampMaxRelays1812(cred.maxRelays);
  const { knownCurrent, verifyAfter = true } = options;
  const before = knownCurrent
    ? knownCurrent.map((relay) => ({ ...relay }))
    : await checkRelays1812(client, cred);
  const diff: Record<number, boolean> = {};
  for (const [key, want] of Object.entries(desired)) {
    const relay = Number(key);
    if (!Number.isInteger(relay) || relay < 0 || relay >= limit) {
      throw httpError(`Relay ${key} is out of range for this gate (0..${limit - 1}).`, 400);
    }
    const existing = before.find((entry) => entry.relay === relay);
    if (existing?.code === '2') {
      throw httpError(`Relay ${relay} status is unknown; refusing to change state.`, 502);
    }
    const active = Boolean(want);
    if ((existing?.code === '1') !== active) diff[relay] = active;
  }
  const settings = buildSetRelays1812Settings(diff, limit);
  if (settings === null) {
    return { before, settings: '', reply: 'NOOP', after: before.map((relay) => ({ ...relay })) };
  }
  const beforeAttempt = Object.values(diff).some(Boolean) ? options.beforeOpenDispatch : undefined;
  const reply = String(
    await callRelay1812WithRetry(
      'SetRelays1812',
      () => client.setRelays1812(userId, password, phoneNumber, masterCode, settings),
      (text) => /^error/i.test(String(text).trim()),
      (text) => isTransientDksReply(String(text)),
      beforeAttempt ? { ...cred, beforeAttempt } : cred,
    ),
  ).trim();
  const after = verifyAfter
    ? await checkRelays1812(client, cred)
    : before.map((relay) =>
        relay.relay in diff
          ? {
              ...relay,
              code: diff[relay.relay] ? '1' : '0',
              state: diff[relay.relay] ? 'On' : 'Off',
            }
          : { ...relay },
      );
  return { before, settings, reply, after };
}
