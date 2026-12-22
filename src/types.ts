/**
 * @module src/types
 *
 * Shapes shared by the server and the web page (web/ui). Types only, apart from the CONN_TYPES lists and their guards.
 * Times are ISO strings once sent as JSON.
 */

import type { BridgeDeviceInfo } from './bridge-devices.ts';

/** How the gate is reached through DKS Cloud (DoorKing32's DKS communication types). */
export const SOAP_CONN_TYPES = ['dks_cellular', 'dks_data_ip', 'dks_voip', 'im_server_modem'] as const;
/** Direct links from this server (DoorKing32's "Network", "RS-232 Direct", and ESP32 Serial Bridge): the Series-30 raw byte stream. */
export const DIRECT_CONN_TYPES = ['network_tcp', 'rs232', 'serial_bridge'] as const;
/** Client-bridged links (e.g. desktop browser Web Serial API): transfers run through /local-sync/* leases. */
export const CLIENT_CONN_TYPES = ['local_serial'] as const;
export const CONN_TYPES = [...SOAP_CONN_TYPES, ...DIRECT_CONN_TYPES, ...CLIENT_CONN_TYPES] as const;
export type ConnType = (typeof CONN_TYPES)[number];
export type SoapConnType = (typeof SOAP_CONN_TYPES)[number];
export type DirectConnType = (typeof DIRECT_CONN_TYPES)[number];
export type ClientConnType = (typeof CLIENT_CONN_TYPES)[number];

export const SYSTEM_FAMILIES = ['series30', 'series4e', 'series1812'] as const;
export type SystemFamily = (typeof SYSTEM_FAMILIES)[number];

/** True when `value` is a recognized DoorKing hardware system family. */
export const isSystemFamily = (value: unknown): value is SystemFamily =>
  (SYSTEM_FAMILIES as readonly unknown[]).includes(value);

/** Structured firmware/board notice produced server-side for clients (e.g. 1812 firmware revision rules). */
export interface BoardNotice {
  severity: 'info' | 'warning';
  code: string;
  message: string;
}

/** Handshake hardware metadata reported by DoorKing 1812 boards (persisted in `managed_gates.board_info`). */
export interface BoardInfo {
  boardId: number;
  fwRev: number;
  compatSuffix: string;
  notices?: BoardNotice[];
}


/** A gate's board model, as a gate admin enters it (Series 30: 1833-1838; Series 4E: 1803PC-1818; none on 1812). */
export type BoardModel = '1833' | '1834' | '1835' | '1837' | '1838' | '1803PC' | '1815' | '1817' | '1818';
/** A board revision letter ('Z' stands for "Z or higher"). */
export type BoardRevision = 'A' | 'B' | 'C' | 'D' | 'E' | 'F' | 'G' | 'H' | 'I' | 'J' | 'K' | 'L' | 'M' | 'N' | 'O' | 'P' | 'Q'
  | 'R' | 'S' | 'T' | 'U' | 'V' | 'W' | 'X' | 'Y' | 'Z';
/** Whether a Series 4E board has MemPLUS ('Y' = On, 'N' = Off), the two values DoorKing32 sends. */
export type MemPlus = 'Y' | 'N';

/** Canonical cross-family board file buffers keyed by lowercase cache filename (`names.bin`, `data1812.bin`, ...). */
export type BoardFiles = Record<string, Buffer>;
/** A names.bin's area-code mode: 10 or 255 area codes (the image has no byte that names it). */
export type AreaCodeMode = 10 | 255;

export type GateSettingKind =
  | 'text'
  | 'number'
  | 'bool'
  | 'enum'
  | 'timeRange'
  | 'dayMask'
  | 'relayMask'
  | 'date'
  | 'device';

export interface GateSettingOption {
  value: string;
  label: string;
}

/** What a gate's family, connection type and board profile allow. */
export interface GateCapabilities {
  systemFamily: SystemFamily;
  liveRelays: boolean;
  fullImageSync: boolean;
  incrementalTransactions: boolean;
  serverInitiated: boolean;
  maxRelays: number;
  builtInRelays: number;
  maxDirectorySlots: number;
  imageSizeBytes: number;
  writesEnabled: boolean;
  supportsTracker: boolean;
  supportsElevators: boolean;
  supportsApb: boolean;
  supportsAreaCodes: boolean;
  supportsDirDigits: boolean;
  supportsHiddenDirectory: boolean;
  supportsFlashCodes: boolean;
  supportsCallForward: boolean;
  supportsDnd: boolean;
  supportsBoardEmail: boolean;
  supportsDeviceTypes: boolean;
  supportsResidentTimeZones: boolean;
  entryCodeDigits: number;
  allowedConnTypes: ConnType[];
  /** The "Area codes" settings the board can hold (empty on a family without area codes). */
  areaCodeModes: AreaCodeMode[];
  supportsOutsideLineDigit: boolean;
  supportsDownloadStamps: boolean;
  supportsMemPlus: boolean;
  supportsRelay0: boolean;
  supportsCards: boolean;
  supportsSecurityLevels: boolean;
  serialBauds: number[];
  /** The on-site relay test from the browser over Web Serial. */
  localRelays: boolean;
  /** True when live relays must be refreshed manually rather than auto-polled (e.g. Series 1812 over network_tcp). */
  manualRelayRefreshOnly: boolean;
  /**
   * Present only when `liveRelays` is false: 'family' when the family has live relays on no connection type,
   * 'connection' when another connection type of the family has them, 'boardRevision' when the board revision took them away.
   */
  liveRelaysReason?: 'connection' | 'family' | 'boardRevision';
  /** Human-readable explanation when `liveRelays` is false. */
  liveRelaysMessage?: string | null;
}

/** True for the direct (non-DKS-Cloud) connection types. */
export const isDirectConnType = (connType: unknown): connType is DirectConnType =>
  (DIRECT_CONN_TYPES as readonly unknown[]).includes(connType);

/** True for the DKS Cloud connection types. */
export const isSoapConnType = (connType: unknown): connType is SoapConnType =>
  (SOAP_CONN_TYPES as readonly unknown[]).includes(connType);

/** True for client-bridged connection types (e.g. browser Web Serial). */
export const isClientConnType = (connType: unknown): connType is ClientConnType =>
  (CLIENT_CONN_TYPES as readonly unknown[]).includes(connType);

/**
 * The admin-only connection details of a gate (GET /api/gates/:phone/login). The direct-link target (netHost, netPort,
 * serialDevice, serialBaud) appears only here, never on GateInfo, the portal or the session.
 */
export interface GateLoginInfo {
  dksUser: string;
  dksPasswordSet: boolean;
  systemFamily: SystemFamily;
  boardInfo?: BoardInfo | null;
  connType: ConnType;
  capabilities: GateCapabilities;
  /** The System Phone sent to DKS Cloud when it differs from the gate's key (two panels sharing one System ID). */
  dksPhone?: string;
  netHost?: string;
  netPort?: number;
  serialDevice?: string;
  serialBaud?: number;
  bridge?: BridgeDeviceInfo;
  /** The board profile inputs as stored (null: Not set / Unknown). */
  boardModel: BoardModel | null;
  boardRevision: BoardRevision | null;
  memPlus: MemPlus | null;
  /** Advice from the last residents pull on whether the profile matches the board; nothing is blocked by it. */
  profileCheck: ProfileCheck;
  /** Every relay hold the server has recorded for the gate, timed or untimed. */
  relayHolds: RelayHold[];
  /** The board firmware revisions the gate's family accepts ([lowest, highest]; null for Series 1812). */
  firmwareRange: [number, number] | null;
}

/** The direct-link options a staff session may use (GET /api/session); the allow lists themselves stay private. */
export interface TransportsInfo {
  networkEnabled: boolean;
  allowedPorts: number[];
  serialEnabled: boolean;
  bridgeEnabled: boolean;
  bridgeHost: string | null;
  bridgeUrl: string | null;
  radioUpdateEnabled: boolean;
}

export interface GateConfig {
  siteName: string;
  memorySize: string;
  areaCodes: string;
  modelNumber: string;
  antiPassBack: 'Y' | 'N';
  interface1816: 'Y' | 'N';
}

export interface DeviceRange { name: string; from: string; to: string }

/**
 * Which optional data the page shows for this gate (missing = shown). Page only; nothing on the gate changes.
 */
export interface GateFeatures { floors: boolean; elevators: boolean }

/**
 * Tracker expansion boards, as in DoorKing32: the System Info "Tracker" box, and on the Relays screen "Additional
 * Relays For Tracker 1" (relays 11-18, commanded by relay 1) and "... Tracker 2" (relays 3-10, commanded by relay 2).
 * Page only: DoorKing32 keeps them in ACCOUNT.DAT (0x312, 0x449, 0x44a), not on the gate; missing = off.
 * prevTime1/prevTime2: written only by the server: the command relay's strike time read when its switch was turned on,
 * put back when it is turned off if the time still reads 0; never taken from a request, and not in the prefs replies.
 */
export interface GateTracker { enabled: boolean; tracker1: boolean; tracker2: boolean; prevTime1?: string; prevTime2?: string }

export type SessionAuthClass = 'full' | 'social_resident';
export type SocialProviderKind = 'google' | 'microsoft' | 'apple' | 'facebook' | 'linkedin';

export interface PublicSocialProviderInfo {
  id: string;
  kind: SocialProviderKind;
  name: string;
  googleClientId?: string;
}

export interface SocialIdentityInfo {
  provider: string;
  providerKind: SocialProviderKind | null;
  providerName: string;
  subject: string;
  email: string;
  linkedAt: string;
  lastUsedAt: string | null;
}

/** Per-gate configuration for the Resident Self-Service Portal & "Buzz Me In" PWA. */
export interface ResidentPortalPrefs {
  enabled: boolean;
  buzzEnabled: boolean;
  buzzRelays: number[];
  pulseSeconds: number;
  maxRerollsPerDay: number;
  autoSendReroll: boolean;
  autoSendVisibility: boolean;
  showSnapshots: boolean;
  allowRequests: boolean;
  requirePasskeyForBuzz: boolean;
  allowSocialLogin: boolean;
}

export type AlertCategory =
  | 'gateFailures'
  | 'suspiciousReports'
  | 'residentRequests'
  | 'residentChanges'
  | 'repeatedDenied'
  | 'adminAudit';

export interface AlertChannelPref {
  email: boolean;
  push: boolean;
}

export type AlertPrefs = Record<AlertCategory, AlertChannelPref>;

export interface AlertExtraRecipient {
  email: string;
  label?: string;
  categories: AlertCategory[];
}

export interface RepeatedDeniedRule {
  enabled: boolean;
  threshold: number;
  windowMinutes: number;
}

export interface GateAlertSettings {
  extraRecipients: AlertExtraRecipient[];
  repeatedDenied: RepeatedDeniedRule;
}

export interface OutboxEmailInfo {
  id: number;
  to: string;
  subject: string;
  kind: string;
  category?: string | null;
  status: string;
  attempts: number;
  error: string | null;
  createdAt: string;
  sentAt: string | null;
}

export interface GatePrefs {
  relayLabels?: Partial<Record<string, string>>; // '0'-'18'
  deviceAssociation?: DeviceRange[];
  gateConfig?: Partial<GateConfig>;
  features?: Partial<GateFeatures>;
  tracker?: Partial<GateTracker>;
  /** Building manager / HOA phone number pre-filled on resident instructions PDF and welcome messages. */
  adminPhone?: string;
  /** When true, every admin action on this gate requires a recent passkey or MFA SSO confirmation. */
  requireStrongAdmin?: boolean;
  /** Opt-in Resident Self-Service Portal settings for this gate. */
  residentPortal?: Partial<ResidentPortalPrefs>;
  /** Per-gate alert routing (extra email recipients and repeated denied-code detection). */
  alerts?: GateAlertSettings;
}

/**
 * A resident or vendor: names.bin + phone.bin + cards.bin joined on directory code ('' where a file has no value).
 */
export interface ResidentRow {
  directoryCode: string;
  name: string;
  type: 'Resident' | 'Vendor' | 'Device';
  hidden: boolean;
  areaCode: string;
  areaCodeIndex: number | null;
  phone: string;
  entryCode: string;
  securityLevel: number | '';
  elevatorRef: number | '';
  floor: number | '';
  cards: string[];
  entryOffset: number | null;
  recordOffset: number | null;
  /** 1812 slot metadata (`0..49` resident slots, `50..99` device-only slots). */
  slotIndex?: number;
  dirCodeByte?: number;
  deviceOnly?: boolean;
  devType?: 'card' | 'transmitter' | 'access_code' | 'other' | '';
  deviceNumber?: string;
  timeZones?: number[];
  relayMode?: 'momentary' | 'hold';
  note?: string; // GET G/residents: the local note (never on the gate)
  /** Local resident email (stored in `resident_portal`, never on the gate). */
  email?: string;
  /** Whether Resident Portal access is enabled for this unit. */
  portalEnabled?: boolean;
  /** True when the resident's portal account is still waiting to accept its email invite. */
  portalInvited?: boolean;
  /** Linked portal username (when enabled). */
  portalUsername?: string;
}

/** A transaction from rcv_out.bin, newest first. minute: the snapshot folder (YYYYMMDD-HHMM). */
export interface TransactionRow {
  ts: number;
  minute: string;
  date: string;
  time: string;
  eventType: string;
  number: string | null;
  lookup: 'directory' | 'entryCode' | 'card' | null;
  name: string;
  access: string;
  relay: string;
  relays?: number[];
  apb: string;
  directoryCode: string;
  camera: boolean; // camera footage can apply (never for gate data transfers, hold-open events or other gate commands)
  raw: string;
  /** Synthetic transaction source (`'portal'` for Buzz Me In opens; omitted/`'gate'` for hardware `tx_history`). */
  source?: 'gate' | 'portal';
  /** Stable key for deduplicating suspicious reports. */
  txKey?: string;
  /** True when this resident already reported this event as suspicious. */
  reported?: boolean;
  /** Saved snapshot/video filenames for this event's minute (populated for Resident Portal activity). */
  snapshotFiles?: string[];
  /** True when the 1812 board's built-in email notification flag (`hourByte & 0x80`) was set. */
  emailSent?: boolean;
}

/**
 * An item changed differently at the gate and in the working copy since the last pull: decided with Keep mine or
 * Take the gate's (POST G/working-copy/conflicts). gate / mine: how the two values differ, in words.
 */
export interface ConflictView { kind: 'resident' | 'card' | 'setting'; key: string; label: string; gate: string; mine: string }

/**
 * GET G/settings: gate settings in the working copy's names.bin (value) and the last pull (gate). Secret values are
 * masked.
 */
export interface GateSettingRow {
  key: string; group: string; name: string; offset: number; size: number; value: string; gate: string;
  editable: boolean; secret: boolean; note: string | null; maxLength: number | null; // maxLength: text settings only
  kind: GateSettingKind;
  min?: number;
  max?: number;
  options?: GateSettingOption[];
  minFwRev?: number;
  maxFwRev?: number;
  help?: string;
}
/** One unsent change in the Send preview (resident, vendor, card, or gate setting). */
export interface SendChange {
  key: string;
  label: string;
  change: 'added' | 'removed' | 'changed';
  fields: { field: string; from: string; to: string; fieldKey?: string; secret?: boolean }[];
}

/**
 * GET /api/gates (master codes are never sent). siteName is '' until the user has connected to the gate.
 * admin: everything including sends, relays, users and DKS login; editor: working-copy edits only; readonly: view, pull and cameras.
 */
export type LogoMode = 'with_name' | 'replace_name';
export type LogoSlot = 'icon' | 'icon_dark' | 'banner' | 'banner_dark';

export interface GateBranding {
  siteName: string;
  logoUrl: string | null;
  logoDarkUrl: string | null;
  bannerUrl: string | null;
  bannerDarkUrl: string | null;
  logoMode: LogoMode;
  slug: string | null;
}

export type GateRole = 'admin' | 'editor' | 'readonly' | 'resident';
export interface GateInfo {
  phoneNumber: string;
  siteName: string;
  addedAt: string;
  role: GateRole;
  logoUrl: string | null;
  logoDarkUrl: string | null;
  bannerUrl: string | null;
  bannerDarkUrl: string | null;
  logoMode: LogoMode;
  logoSlug: string | null;
  customDomain: string | null;
  systemFamily: SystemFamily;
  boardInfo?: BoardInfo | null;
  connType: ConnType;
  capabilities: GateCapabilities;
  /** Relays this gate can open/pulse right now (built-in + enabled Tracker relays). */
  openableRelays: number[];
  /** The board profile inputs as stored (null: Not set / Unknown). */
  boardModel: BoardModel | null;
  boardRevision: BoardRevision | null;
  memPlus: MemPlus | null;
}
export type SsoAccessMode = 'off' | 'optional' | 'required';

/**
 * Someone with access to a gate (G/users, History).
 * email: confirmed; pendingEmail: waiting for its confirmation link; invited: hasn't accepted their invitation yet.
 */
export interface GateUser {
  username: string; email: string; pendingEmail: string; phone: string; invited: boolean; role: GateRole; grantedBy: string; grantedAt: string; lastSignIn: string | null;
  ssoProviders?: string[];
  ssoProviderId?: string | null;
  ssoMode?: SsoAccessMode;
  passkeyCount?: number;
  biometricKeyCount?: number;
  portalUnits?: string[];
}
export type ApiKeyScope =
  | 'gate:read'
  | 'directory:read' | 'directory:write'
  | 'transactions:read' | 'insights:read' | 'history:read'
  | 'settings:read' | 'settings:write'
  | 'gate:pull' | 'gate:send'
  | 'relays:read' | 'relays:trigger'
  | 'schedules:read' | 'schedules:write'
  | 'cameras:read' | 'cameras:write';

/** G/api-keys: an API key of the gate (never the key itself, which is shown once when created). */
export interface ApiKeyInfo {
  id: string; name: string; role: GateRole; scopes: ApiKeyScope[] | null; createdBy: string; createdAt: string; expiresAt: string | null; lastUsedAt: string | null;
}
/**
 * /api/me/passkeys: one of the user's passkeys. site: the name it works on (the public name, or localhost); synced:
 * backed up by a passkey provider (iCloud Keychain, Google Password Manager, …), so it is on the user's other devices too.
 */
export interface PasskeyInfo { id: string; name: string; site: string; synced: boolean; createdAt: string; lastUsedAt: string | null }

/**
 * setup: no account exists yet, so the page offers to create the first one.
 * A single sign-on provider ("Sign in with <name>") and a sign-in linked to the account.
 */
export interface SsoProviderInfo { id: string; name: string; googleClientId?: string; hostedDomain?: string }

/** Why a job failed, where a client offers its own way out. */
export type JobErrorCode = 'BOARD_CHANGED_OUT_OF_BAND';

/** GET G/job: the gate connection (pull or send) and its log lines. */
export interface Job {
  state: 'idle' | 'running' | 'done' | 'failed';
  what?: string;
  phoneNumber?: string;
  user?: string;
  startedAt?: string;
  finishedAt?: string;
  log: string[];
  error?: string;
  errorCode?: JobErrorCode; // a failure the client acts on: the board was programmed from another PC (Pull, or send again with forceOverwrite)
  adding?: boolean; // the connection that checks a gate being added
  busyElsewhere?: boolean; // idle, but another gate with the same DKS login has a connection running
  localSync?: boolean; // true while running or finished via client-bridged Web Serial sync
  linkOffline?: true; // true when idle and the gate's Serial Bridge device is offline
}

export interface HistoryEvent {
  id: string;
  time: string;
  user: string;
  action: string;
  summary: string;
  result?: string;
  error?: string;
  details?: { key: string; label: string; change: string; fields: { field: string; from: string; to: string }[] }[];
  revertOf?: string;
  revertible: boolean;
  revertedBy: { id: string; user: string; time: string } | null;
}

/** GET G/residents/:code/history: one History change of a directory code (see entryHistory in audit.ts). */
export interface EntryChange {
  id: string; time: string; user: string; action: string; summary: string; change: string;
  fields: { field: string; from: string; to: string }[];
  revertedBy: { id: string; user: string; time: string } | null;
}

export type ScheduleAction = 'send' | 'residents' | 'transactions' | 'snapshots';

export interface ScheduleInput {
  days: number[]; // 0-6 = Sun-Sat
  time: string; // HH:MM, 24-hour
  actions: ScheduleAction[];
  enabled: boolean;
}

export interface Schedule extends ScheduleInput {
  id: string;
  phoneNumber: string;
  user: string;
  createdAt: string;
  lastDue: string | null;
  lastRun: string | null;
  lastResult: string | null;
  lastError: string | null;
  nextRun: string | null;
  queued?: boolean;
}

export interface CameraChannel { channel: number; name: string; relays?: number[] }

export interface CameraSettings {
  enabled: boolean;
  serial: string;
  username: string;
  channels: CameraChannel[];
  clockOffset: number;
  mode: 'snapshots' | 'video';
  frames: number;
  framesAfter: number;
  clipTries: number;
  events: 'access' | 'all';
  backfillHours: number;
  keepDays?: number; // days saved snapshots are kept (15, 30, 60, 90); 0 or missing = forever
  savedBy: string;
  savedAt: string;
}

export interface SnapshotMinute {
  status: string; // done, partial, failed, or removed (files deleted; error says why)
  files: string[];
  error: string | null;
  attempts: number;
  videoAttempts: number;
  at: string;
  shifts: Record<string, number>;
  short: Record<string, number>;
}

export interface SnapshotRun {
  state: 'running' | 'done' | 'stopped' | 'failed';
  startedAt: string;
  finishedAt?: string;
  log: string[];
  minute?: string;
  again?: boolean;
  stopping?: boolean;
  error?: string;
  progress?: {
    minutes: number; minutesDone: number; frames: number; framesDone: number; current: string | null;
    byMinute: Record<string, { frames: number; done: number }>;
  };
  result?: { minutes: number; done: number; partial: number; failed: number; stopped: boolean; error?: string } | null;
}

export interface Relay { relay: number; code: string; state: string; name: string }

/** Active auto-release timer for a held-open relay (Safe Hold-Open). */
export interface RelayTimer {
  phone: string;
  relay: number;
  releaseAt: string;
  setBy: string;
  createdAt: string;
  attempts: number;
  lastError: string | null;
}

/** A relay the server records as held: a timed row has an auto-release time, an untimed one (`releaseAt` null) has none. */
export type RelayHold = Omit<RelayTimer, 'releaseAt'> & { releaseAt: string | null };

/**
 * Whether the Memory chips byte (names.bin 0xFB) of the last residents pull agrees with the gate's board model
 * (Series 30) or MemPLUS input (Series 4E). chip is that byte, null when there is no base or the family has no check.
 */
export interface ProfileCheck { state: 'ok' | 'mismatch' | 'unknown'; chip: number | null }

/** One archived residents pull available for diffing and rollback. */
export interface PullArchiveEntry {
  id: number;
  pulledAt: string;
  actor: string;
  residentsCount: number;
  cardsCount: number;
}

/** Dormant resident/vendor credential from the access audit dashboard. */
export interface DormantEntry {
  directoryCode: string;
  name: string;
  type: string;
  entryCode: string;
  cards: string[];
  lastSeen: string | null;
  totalEvents: number;
}

/** Assigned card/remote with no use in the audit window (even when its owner used another credential). */
export interface DormantCardEntry {
  cardNumber: string;
  directoryCode: string;
  name: string;
  type: string;
  lastSeen: string | null;
  totalEvents: number;
}

/** Assigned entry code with no use in the audit window (even when its owner used a card or directory call). */
export interface DormantCodeEntry {
  entryCode: string;
  directoryCode: string;
  name: string;
  type: string;
  lastSeen: string | null;
  totalEvents: number;
}

/** Unassigned card observed in `tx_history`. */
export interface UnknownCardActivity {
  cardNumber: string;
  uses: number;
  admits: number;
  denies: number;
  lastSeen: string;
  lastMinute: string;
  hasSnapshot: boolean;
}

/** Entry code usage stats (high-frequency / off-hours detection). */
export interface EntryCodeUsage {
  entryCode: string;
  directoryCode: string;
  name: string;
  type: string;
  uses: number;
  distinctDays: number;
  offHoursUses: number;
  lastSeen: string;
  flagged: boolean;
}

/** Response from `GET /api/gates/:phone/audit`. */
export interface AccessAuditReply {
  days: number;
  dormant: DormantEntry[];
  dormantCards: DormantCardEntry[];
  dormantCodes: DormantCodeEntry[];
  unknownCards: UnknownCardActivity[];
  entryCodes: EntryCodeUsage[];
  traffic: {
    totalEvents: number;
    admits: number;
    denies: number;
    holds: number;
    openCycles: number;
    byHour: number[];
    byDay: { date: string; admits: number; denies: number }[];
  };
}

export type WebhookEvent =
  | 'pull.completed'
  | 'send.completed'
  | 'send.failed'
  | 'relay.changed'
  | 'suspicious.reported';

/** Configured outbound webhook (signing secret never returned after creation). */
export interface WebhookInfo {
  id: string;
  name: string;
  url: string;
  events: WebhookEvent[];
  enabled: boolean;
  createdBy: string;
  createdAt: string;
}

/** One subscribed Web Push device for a user. */
export interface PushSubscriptionInfo {
  id: string;
  label: string;
  createdAt: string;
  lastUsedAt: string | null;
}

/** One synthetic "Portal Open" transaction recorded when a resident uses Buzz Me In. */
export interface PortalEvent {
  id: number;
  phone: string;
  directoryCode: string;
  username: string;
  relay: number;
  eventType: string;
  access: string;
  ts: string;
  result: string;
  error: string | null;
}

/** One resident self-service change request. */
export interface ResidentRequest {
  id: number;
  phone: string;
  directoryCode: string;
  residentName?: string;
  username: string;
  kind: 'phone' | 'hidden' | 'cardIssue' | 'other';
  payload: Record<string, unknown>;
  note: string;
  status: 'pending' | 'approved' | 'rejected';
  createdAt: string;
  reviewedBy: string | null;
  reviewedAt: string | null;
  reviewNote: string | null;
}

/** One suspicious-activity report filed by a resident on their own transaction. */
export interface SuspiciousReport {
  id: number;
  phone: string;
  directoryCode: string;
  residentName?: string;
  username: string;
  txSource: 'gate' | 'portal';
  txKey: string;
  txTs: string;
  txSummary: string;
  note: string;
  status: 'open' | 'resolved';
  createdAt: string;
  reviewedBy: string | null;
  reviewedAt: string | null;
  reviewNote: string | null;
}

/** One login audit event shown to gate admins. */
export interface LoginAuditEntry {
  id: number;
  username: string | null;
  identifier: string;
  role: string | null;
  method: string;
  outcome: string;
  reason: string | null;
  ip: string;
  userAgent: string;
  createdAt: string;
}

/** GET /api/portal/gates/:phone/me response. */
export interface PortalMeReply {
  gate: {
    phoneNumber: string;
    siteName: string;
    adminPhone: string;
    grantAccessDigit: string;
    logoUrl: string | null;
    logoDarkUrl: string | null;
    bannerUrl: string | null;
    bannerDarkUrl: string | null;
    logoMode: LogoMode;
    systemFamily: SystemFamily;
    boardInfo?: BoardInfo | null;
    connType: ConnType;
    capabilities: GateCapabilities;
  };
  logoUrl: string | null;
  logoDarkUrl: string | null;
  bannerUrl: string | null;
  bannerDarkUrl: string | null;
  logoMode: LogoMode;
  units: { directoryCode: string; name: string }[];
  unit: {
    directoryCode: string;
    name: string;
    phone: string;
    entryCode: string;
    hidden: boolean;
    cards: { number: string; device: string }[];
    email: string;
  };
  portal: ResidentPortalPrefs & {
    buzzRelayLabels: { relay: number; name: string }[];
    allBuzzRelayLabels?: { relay: number; name: string }[];
    hiddenRelays?: number[];
  };
  reroll: { usedToday: number; maxPerDay: number; remainingToday: number; pendingSend: boolean; nextScheduledSend: string | null };
}

/** GET /api/portal/gates/:phone/status response. */
export interface PortalStatusReply {
  available: boolean;
  /** e.g. `'offline'` when the gate's Serial Bridge device is offline or updating its radio stick. */
  busyReason?: string;
  percent: number | null;
  phase?: string | null;
  cooldownSeconds: number;
  liveRelaysSupported: boolean;
}

/** GET /api/portal/gates/:phone/activity response. */
export interface PortalActivityReply {
  rows: TransactionRow[];
  showSnapshots: boolean;
}

/** One outbound webhook delivery log entry. */
export interface WebhookDelivery {
  id: number;
  webhookId: string;
  event: string;
  status: 'queued' | 'sent' | 'failed';
  attempts: number;
  lastStatus: number | null;
  lastError: string | null;
  createdAt: string;
  sentAt: string | null;
}

/** Outbound email delivery mode configured for a gate. */
export type GateEmailMode = 'default' | 'smtp';

/** SMTP transport encryption mode for per-gate BYO SMTP. */
export type GateSmtpSecurity = 'smtps' | 'starttls' | 'auto';

/** Public SMTP configuration returned to gate admins (never includes the raw password). */
export interface GateSmtpPublicInfo {
  host: string;
  port: number;
  security: GateSmtpSecurity;
  username: string;
  hasPassword: boolean;
  fromAddress: string;
}

/** Per-gate outbound email configuration returned by GET/PUT `/api/gates/:phone/email`. */
export interface GateEmailSettingsInfo {
  mode: GateEmailMode;
  fromName: string;
  replyTo: string;
  smtp: GateSmtpPublicInfo | null;
  testedAt: string | null;
  updatedBy: string;
  updatedAt: string | null;
  platformEmailEnabled: boolean;
  platformFromAddress: string;
}

/** Result of POST `/api/gates/:phone/email/test`. */
export interface GateEmailTestResult {
  ok: boolean;
  mode: GateEmailMode;
  sentTo?: string;
  testedAt?: string;
  error?: string;
}
