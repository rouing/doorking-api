/**
 * @module src/cloud-wire
 *
 * Wire types mirrored from `doorking-cloud/src/sdk/types.ts` for the internal HTTP sidecar
 * contract (`/health`, `/internal/v1/*`). Types only; no runtime dependencies.
 */

/** Directory tab discriminator used by tab-parameterized CRUD operations. */
export type DirectoryTab = 'resident' | 'vendor';

/** Credentials used to authenticate a DK Cloud portal session. */
export interface DkCloudCredentials {
  /** DK Cloud User ID. */
  username: string;
  /** DK Cloud Password. */
  password: string;
}

/** Authoritative gate binding checked before portal writes and transmits. */
export interface GateBinding {
  /** DK Cloud Entry System ID (numeric string, 1..12 digits). */
  entrySystemId: string;
  /** Normalized gate wire phone number. */
  wirePhone: string;
  /** Gate master code. */
  masterCode: string;
}

/** Card number and per-device note (`null` when unreadable on the portal). */
export interface PortalCard {
  device: string;
  /** Per-device note (up to 80 chars), or `null` when it could not be read reliably. */
  notes: string | null;
}

/** Portal-only owner and device notes retained across unfinished operations. */
export interface CarriedNotes {
  /** Map keyed by normalized directory code -> owner note text. */
  owners: Record<string, string>;
  /** Map keyed by normalized card number -> card note text. */
  devices: Record<string, string>;
}

/** Resident row from the DK Cloud Residents directory tab. */
export interface Resident {
  id: string;
  name: string;
  hide: boolean;
  areaCode: string;
  phone: string;
  directoryCode: string;
  entryCode: string;
  securityLevel: string;
  deviceType: string;
  device: string;
  multiDevice: string;
  floor: string;
  elevatorRefno: string;
  notes: string;
  extraDevices: string;
  /** Parsed card entries with per-device notes from the device grid. */
  cards: PortalCard[];
}

/** Mutable fields accepted when creating or updating a Resident. */
export interface ResidentInput {
  name?: string;
  hide?: boolean;
  areaCode?: string;
  phone?: string;
  directoryCode?: string;
  entryCode?: string;
  securityLevel?: string;
  floor?: string;
  elevatorRefno?: string;
  notes?: string;
}

/** Mutable fields accepted when attaching a card/device to a Resident or Vendor. */
export interface ResidentDeviceInput {
  device: string;
  notes?: string;
}

/** Custom column header labels for Residents and Vendors tabs. */
export interface ResidentSettings {
  residentHeader: string;
  vendorHeader: string;
}

/** Vendor row from the DK Cloud Vendors directory tab. */
export interface Vendor {
  id: string;
  name: string;
  directoryCode: string;
  entryCode: string;
  securityLevel: string;
  deviceType: string;
  device: string;
  multiDevice: string;
  floor: string;
  elevatorRefno: string;
  notes: string;
  extraDevices: string;
  /** Parsed card entries with per-device notes from the device grid. */
  cards: PortalCard[];
}

/** Mutable fields accepted when creating or updating a Vendor. */
export interface VendorInput {
  name?: string;
  directoryCode?: string;
  entryCode?: string;
  securityLevel?: string;
  floor?: string;
  elevatorRefno?: string;
  notes?: string;
}

/** Per-relay tone and entry-code range configuration on `SysInfo`. */
export interface RelayToneConfig {
  relayIndex: 0 | 1 | 2;
  momentary: string;
  hold: string;
  release: string;
  hold1Hr: string;
  postal: boolean;
  rotary: boolean;
  entryCodeFrom: string;
  entryCodeTo: string;
}

/** Entry system hardware/behavior configuration from `SysInfo`. */
export interface SystemInfo {
  memory: string;
  talkTime: string;
  digitsInDirCode: string;
  antiPassBackEnabled: boolean;
  serviceType: string;
  modelNumber: string;
  areaCodes: string;
  areaCodesOptions: string[];
  dialFirst: string;
  relays: RelayToneConfig[];
  transactionsEnabled: boolean;
  interfaceWith: boolean;
  trackerEnabled: boolean;
  multipleSystems: boolean;
  baudRate: string;
  timeZone: string;
}

/** Partial update payload for `SysInfo` (read-only identity and option-list fields omitted). */
export type SystemInfoUpdate = Partial<
  Omit<SystemInfo, 'relays' | 'memory' | 'digitsInDirCode' | 'modelNumber' | 'areaCodesOptions'>
> & {
  relays?: Array<Partial<RelayToneConfig> & { relayIndex: 0 | 1 | 2 }>;
};

/** Seven-day boolean schedule mask. */
export interface DaysOfWeek {
  sun: boolean;
  mon: boolean;
  tue: boolean;
  wed: boolean;
  thu: boolean;
  fri: boolean;
  sat: boolean;
}

/** Hold-open schedule slot (`1..7` regular, `999` holiday). */
export interface HoldOpenSlot {
  slot: 1 | 2 | 3 | 4 | 5 | 6 | 7 | 999;
  beginTime: string;
  endTime: string;
  days: DaysOfWeek;
  /** Map of relay index `0..18` -> checked. */
  relays: Record<number, boolean>;
}

/** Security level time-zone configuration (`"02".."30"`, TZ `1..4`). */
export interface SecurityLevelConfig {
  /** Editable two-digit security level string, e.g. `"02".."30"`. */
  level: string;
  /** Time zone `1..4` (`4` is `"HOL"` when `holidaysForSecurityLevels` is enabled). */
  timeZone: 1 | 2 | 3 | 4;
  /** Current button label shown on the page (`"TZ1"` | `"TZ2"` | `"TZ3"` | `"TZ4"` | `"HOL"`). */
  timeZoneLabel?: string;
  /** True when `timeZone === 4` and Holidays For Security Levels is enabled. */
  isHolidayMode?: boolean;
  description: string;
  beginTime: string;
  endTime: string;
  days: DaysOfWeek;
  /** Relay index `0..18` -> enabled (absent relay controls are omitted). */
  relays: Record<number, boolean>;
  /** Floor `1..64` -> `{ label, enabled }` (sparse; absent floor rows are omitted). */
  floors: Record<number, { label: string; enabled: boolean }>;
}

/** Anti-Pass Back configuration page state. */
export interface AntiPassBackConfig {
  mode: string;
  modeOptions: string[];
  recordFacilityCounterEvery: string;
  recordFacilityCounterEveryOptions: string[];
  /** Relay index `0..18` -> enabled (absent relay controls are omitted). */
  relaysIn: Record<number, boolean>;
  /** Relay index `0..18` -> enabled (absent relay controls are omitted). */
  relaysOut: Record<number, boolean>;
  resyncAllDevices: boolean;
  enableResyncList: boolean;
  resyncList: [string, string, string, string, string];
  resetFacilityCounter: boolean;
  facilityCounter: string;
  enableScheduledResyncAll: boolean;
  scheduledResyncDays: DaysOfWeek;
  scheduledResyncTime: string;
}

/** Relay row from `Relays.aspx`. */
export interface RelayConfig {
  index: number;
  header: string;
  holdOpen: boolean;
  description: string;
  /** Relay time formatted as 2-digit seconds (empty for Tracker expansion relays `3..18`). */
  time: string;
}

/** Full `Relays.aspx` configuration including Tracker expansion board toggles. */
export interface RelaysPageConfig {
  relays: RelayConfig[];
  tracker1Available: boolean;
  tracker1Enabled: boolean;
  tracker2Available: boolean;
  tracker2Enabled: boolean;
}

/**
 * Expected before-state for `update_relays`. Derived `holdOpen` indicators (driven by
 * Hold Open) are always omitted. Tracker availability, child flags, and relay 1/2
 * strike times are omitted when hidden or subject to an unknown Tracker reset.
 */
export interface RelaysExpectedBefore {
  relays: Array<Omit<RelayConfig, 'holdOpen' | 'time'> & { time?: string }>;
  tracker1Available?: boolean;
  tracker1Enabled?: boolean;
  tracker2Available?: boolean;
  tracker2Enabled?: boolean;
}

/** Expansion relay board range (`'tracker1'` = relays `11..18`, `'tracker2'` = relays `3..10`). */
export type TrackerRange = 'tracker1' | 'tracker2';

/** Options for toggling Tracker expansion boards during relay updates. */
export interface UpdateRelaysOptions {
  /** Enable/disable Tracker expansion board 1 (relays `11..18`). */
  tracker1Enabled?: boolean;
  /** Enable/disable Tracker expansion board 2 (relays `3..10`). */
  tracker2Enabled?: boolean;
}

/** Mass-enabled device association entry. */
export interface DeviceAssociationEntry {
  index: number;
  device: string;
  from: string;
  to: string;
}

/** Facility codes configuration (`1..10`). */
export interface FacilityCodesConfig {
  enabled: boolean;
  codes: Array<{ index: number; value: string }>;
}

/** Single holiday entry (`seq` `1..32` on Series 30 hardware). */
export interface HolidayEntry {
  seq: number;
  name: string;
  month: string;
  day: string;
}

/** Holiday schedule configuration page state. */
export interface HolidayScheduleConfig {
  /** When true, TZ4 on all Security Levels becomes the Holiday schedule (`"HOL"`). */
  holidaysForSecurityLevels: boolean;
  holidays: HolidayEntry[];
}

/**
 * System display message snapshot read from `SysMsg.aspx`, carrying the active mode
 * plus both the single-line and 8-line text sets regardless of which mode is active.
 */
export interface SystemMessageConfig {
  mode: 'Single Line' | '8 Line';
  singleLineMessage: string;
  singleLineInstructions: string;
  /** Four 20-char message inputs (`txt8LineMsg1..4`). */
  eightLineMessages: [string, string, string, string];
  /** Four 20-char instruction inputs (`txt8LineInstr1..4`). */
  eightLineInstructions: [string, string, string, string];
}

/** Mode-discriminated update payload for `SysMsg.aspx` (never switches display mode). */
export type SystemMessageUpdate =
  | {
      mode: 'Single Line';
      singleLineMessage?: string;
      singleLineInstructions?: string;
    }
  | {
      mode: '8 Line';
      eightLineMessages?: [string, string, string, string];
      eightLineInstructions?: [string, string, string, string];
    };

/** Relay-to-elevator permission matrix (`matrix[relayIndex][1..8]`). */
export interface RelayElevatorMatrix {
  matrix: Record<number, Record<number, boolean>>;
}

/** Single elevator reference entry. */
export interface ElevatorReferenceEntry {
  index: number;
  text: string;
  elevators: Record<number, boolean>;
}

/**
 * Portal content stored in snapshots and used for preflight, restore, inspection, and replay.
 * Explicitly excludes `entrySystem` (master code) and `scheduledTransfers` (sibling systems).
 */
export interface PortalContent {
  residents: Resident[];
  vendors: Vendor[];
  residentSettings: ResidentSettings;
  systemInfo: SystemInfo;
  holdOpen: HoldOpenSlot[];
  /** Map keyed by security-level identifier (e.g. `"02:1"`). */
  securityLevels: Record<string, SecurityLevelConfig>;
  antiPassBack: AntiPassBackConfig;
  relaysConfig: RelaysPageConfig;
  deviceAssociations: DeviceAssociationEntry[];
  facilityCodes: FacilityCodesConfig;
  holidays: HolidayScheduleConfig;
  systemMessage: SystemMessageConfig;
  relayElevator: RelayElevatorMatrix;
  elevatorReferences: ElevatorReferenceEntry[];
  /** ISO-8601 UTC timestamp when this projection was captured. */
  fetchedAt: string;
}

/** Full read-only portal projection returned by the sidecar (alias of {@link PortalContent}). */
export type PortalProjection = PortalContent;

/** Staged resident mutation input excluding unverified `floor` writes. */
export type StagedResidentInput = Omit<ResidentInput, 'floor'>;

/** Staged vendor mutation input excluding unverified `floor` writes. */
export type StagedVendorInput = Omit<VendorInput, 'floor'>;

/** Full resident form fields and card multiset expected before an update or delete step. */
export interface ResidentBeforeState {
  fields: {
    name: string;
    hide: boolean;
    areaCode: string;
    phone: string;
    directoryCode: string;
    entryCode: string;
    securityLevel: string;
    floor: string;
    elevatorRefno: string;
    notes: string;
  };
  cards: PortalCard[];
}

/** Full vendor form fields and card multiset expected before an update or delete step. */
export interface VendorBeforeState {
  fields: {
    name: string;
    directoryCode: string;
    entryCode: string;
    securityLevel: string;
    floor: string;
    elevatorRefno: string;
    notes: string;
  };
  cards: PortalCard[];
}

/** Starting state of an existing resident or vendor touched by an apply plan, sent once. */
export type PlannedOwnerBefore =
  | { tab: 'resident'; directoryCode: string; before: ResidentBeforeState }
  | { tab: 'vendor'; directoryCode: string; before: VendorBeforeState };

/** Shared base fields present on every ordered {@link CloudStep}. */
export interface CloudStepBase {
  /** Stable identifier for this step within an operation's `step_plan`. */
  stepId: string;
}

/** Discriminated union describing every ordered portal mutation executed by `/apply`. */
export type CloudStep =
  | (CloudStepBase & {
      kind: 'delete_resident';
      directoryCode: string;
    })
  | (CloudStepBase & {
      kind: 'delete_vendor';
      directoryCode: string;
    })
  | (CloudStepBase & {
      kind: 'add_resident';
      data: StagedResidentInput;
    })
  | (CloudStepBase & {
      kind: 'add_vendor';
      data: StagedVendorInput;
    })
  | (CloudStepBase & {
      kind: 'update_resident';
      directoryCode: string;
      data: StagedResidentInput;
    })
  | (CloudStepBase & {
      kind: 'update_vendor';
      directoryCode: string;
      data: StagedVendorInput;
    })
  | (CloudStepBase & {
      kind: 'delete_device';
      tab: DirectoryTab;
      directoryCode: string;
      device: string;
    })
  | (CloudStepBase & {
      kind: 'add_device';
      tab: DirectoryTab;
      directoryCode: string;
      data: ResidentDeviceInput;
    })
  | (CloudStepBase & {
      kind: 'update_system_info';
      data: SystemInfoUpdate;
      expectedBefore: SystemInfo;
    })
  | (CloudStepBase & {
      kind: 'update_relays';
      relays: Array<{ index: number; time?: string; holdOpen?: boolean; description?: string }>;
      options?: UpdateRelaysOptions;
      expectedBefore: RelaysExpectedBefore;
    })
  | (CloudStepBase & {
      kind: 'update_hold_open';
      slot: HoldOpenSlot;
      expectedBefore: HoldOpenSlot[];
      /** Expansion relay ranges toggled by this plan; one-sided keys may differ. */
      toggledTrackerRanges?: TrackerRange[];
    })
  | (CloudStepBase & {
      kind: 'update_security_level';
      config: SecurityLevelConfig;
      expectedBefore: SecurityLevelConfig;
      /** Expansion relay ranges toggled by this plan; one-sided keys may differ. */
      toggledTrackerRanges?: TrackerRange[];
    })
  | (CloudStepBase & {
      kind: 'update_anti_pass_back';
      config: Omit<AntiPassBackConfig, 'modeOptions' | 'recordFacilityCounterEveryOptions'>;
      expectedBefore: AntiPassBackConfig;
      /** Expansion relay ranges toggled by this plan; one-sided keys may differ. */
      toggledTrackerRanges?: TrackerRange[];
    })
  | (CloudStepBase & {
      kind: 'update_facility_codes';
      config: FacilityCodesConfig;
      expectedBefore: FacilityCodesConfig;
    })
  | (CloudStepBase & {
      kind: 'update_holidays';
      config: HolidayScheduleConfig;
      expectedBefore: HolidayScheduleConfig;
    })
  | (CloudStepBase & {
      kind: 'update_system_message';
      config: SystemMessageUpdate;
      expectedBefore: SystemMessageConfig;
    })
  | (CloudStepBase & {
      kind: 'update_relay_elevator';
      config: RelayElevatorMatrix;
      expectedBefore: RelayElevatorMatrix;
      /** Expansion relay ranges toggled by this plan; one-sided keys may differ. */
      toggledTrackerRanges?: TrackerRange[];
    })
  | (CloudStepBase & {
      kind: 'update_elevator_references';
      references: ElevatorReferenceEntry[];
      expectedBefore: ElevatorReferenceEntry[];
    });

/** In-memory phase reported by a sidecar operation. */
export type OperationPhase =
  | 'preflight'
  | 'preflight_ready'
  | 'applying'
  | 'applied'
  | 'transmitting'
  | 'transmit_complete'
  | 'failed'
  | 'cancelled';

/** Record of a single dispatched or completed write step during `/apply`. */
export interface AppliedStepRecord {
  stepId: string;
  kind: CloudStep['kind'];
  status: 'applied' | 'indeterminate';
  /** ISO-8601 UTC timestamp when this step was dispatched or completed. */
  at: string;
}

/** Structured error payload surfaced on `GET /internal/v1/operations/:id`. */
export interface SidecarOperationError {
  code: string;
  message: string;
  details?: Record<string, unknown>;
}

/** Full state returned by `GET /internal/v1/operations/:id`. */
export interface SidecarOperationState {
  operationId: string;
  phase: OperationPhase;
  progress: {
    completed: number;
    total: number;
    skipped?: number;
    currentStep?: string;
  };
  appliedSteps: AppliedStepRecord[];
  /** Matched `SessionLog.aspx` `SessionID` once pinned (never the Send page receipt). */
  dataCommSessionId: string | null;
  /** Send page `#hdnDataCommSessionID` receipt proving DoorKing accepted the send. */
  sendReceiptId: string | null;
  /** Bounded text of the matched `SessionLog.aspx` row while running or once settled. */
  sessionLog: string | null;
  sendTriggered: boolean;
  activeSendSlots: string[];
  /** True once the sidecar finished executing the apply plan; never resets to `false`. */
  applyCompleted: boolean;
  terminalStatus: 'completed' | 'failed' | 'cancelled' | null;
  /** Epoch-ms timestamp granted by `api` until which the sidecar may hold the account; `null` once released. */
  grantUntil: number | null;
  error: SidecarOperationError | null;
}

/** Response returned by `GET /health` (unauthenticated). */
export interface SidecarHealthResponse {
  ok: boolean;
  uptimeMs: number;
  activeSessions: number;
  maxSessions: number;
  browserConnected: boolean;
}

/** Sanitized entry system item returned by `POST /internal/v1/discover`. */
export interface DiscoverEntrySystem {
  id: string;
  entrySystemName: string;
  systemPhone: string;
  masterCode: string;
  permission: string;
  status: string;
  usable: boolean;
  unusableReason: 'permission' | 'status' | null;
}

/** Response returned by `POST /internal/v1/discover`. */
export interface DiscoverResponse {
  systems: DiscoverEntrySystem[];
}

/** Response returned by `202` async command endpoints (`/operations`, `/apply`, `/transmit`). */
export interface OperationAcceptedResponse {
  operationId: string;
  phase: OperationPhase;
  applyCompleted: boolean;
  appliedSteps: AppliedStepRecord[];
}

/** Response returned by `GET /internal/v1/operations/:id/projection?phase=preflight|applied`. */
export interface OperationProjectionResponse {
  operationId: string;
  phase: 'preflight' | 'applied';
  fetchedAt: string;
  projection: PortalProjection;
}

/** Response returned by synchronous `POST /internal/v1/operations/:id/cancel`. */
export interface CancelOperationResponse {
  operationId: string;
  phase: 'cancelled';
  appliedSteps: AppliedStepRecord[];
  applyCompleted: boolean;
}
