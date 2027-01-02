/**
 * @module src/gate-list
 *
 * Gates managed by this server (table managed_gates) and who may use them (table gate_access), see db.ts. A gate
 * is added once, after a successful connection with its DKS login and master code (the server checks that before
 * calling registerGate), by a user who becomes its first admin. Its DKS login and master code are encrypted.
 * Roles: 'admin' (everything, including the gate's users and login) and 'readonly' (view, pull, cameras). A gate
 * always keeps at least one admin.
 */
import { all, encrypt, decrypt, one, run, transaction, phoneDigits } from './db.ts';
import type { Store } from './db.ts';
import { noteKey } from './notes.ts';
import { revokePendingPortalInvites } from './share-invites.ts';
import {
  ALERT_CATEGORIES,
  deleteUserCompletely,
  normalizeAlertPrefs,
  userKey,
  type AlertCategory,
} from './users.ts';
import { randomInt } from 'node:crypto';
import {
  CONN_TYPES,
  SYSTEM_FAMILIES,
  isClientConnType,
  isSystemFamily,
  type BoardInfo,
  type BoardModel,
  type BoardRevision,
  type ConnType,
  type GateRole,
  type GateUser,
  type MemPlus,
  type SsoAccessMode,
  type SystemFamily,
} from './types.ts';
import type { BoardModelProfile, ProfileInputs } from './board-profiles.ts';
import { endOperationForBindingChange } from './cloud-operations.ts';
import { httpError } from './errors.ts';
import { bodyText } from './text.ts';
import { getFamilyAdapter } from './families/index.ts';
import {
  capabilitiesFor,
  checkConnType,
  familySupportsMemPlus,
  SERIES1812_CONN_TYPES,
  SERIES30_CONN_TYPES,
  SERIES4E_CONN_TYPES,
} from './gate-pull.ts';
import {
  normalizeDeviceId,
  registerBridgeDevice,
  soleGateBridge,
  type BridgeBoardVariant,
  type BridgeKeySource,
} from './bridge-devices.ts';
import {
  checkNetHost,
  checkNetPort,
  checkSerialBaud,
  checkSerialDevice,
  defaultNetPortFor,
} from './transports/link-target.ts';

export type { GateRole, GateUser };
const GATE_ROLES: GateRole[] = ['admin', 'editor', 'readonly'];

/**
 * A managed gate. phoneNumber is the gate's numeric key everywhere on this server (URLs, files, locks); dksPhone, when
 * set, is the System Phone sent to DKS Cloud instead (two panels sharing one System ID). The direct-link target
 * (netHost/netPort for network_tcp, serialDevice/serialBaud for rs232) is admin-only.
 */
export interface GateRecord {
  phoneNumber: string;
  masterCode: string;
  dksUser: string;
  dksPassword: string;
  addedBy: string;
  addedAt: string;
  systemFamily: SystemFamily;
  boardInfo: BoardInfo | null;
  connType: ConnType;
  /** The board profile a gate admin entered: null = Not set (model, MemPLUS) or Unknown (revision). */
  boardModel: BoardModel | null;
  boardRevision: BoardRevision | null;
  memPlus: MemPlus | null;
  /** Whether the DK Cloud overlay is enabled on this Series 30 SOAP gate. */
  dkCloudEnabled: boolean;
  /** Admin-only DK Cloud Entry System ID (never returned on GateInfo, userGates, or non-admin responses). */
  dkCloudEntrySystemId?: string;
  dksPhone?: string;
  netHost?: string;
  netPort?: number;
  serialDevice?: string;
  serialBaud?: number;
  bridgeDevice?: string;
}

/** What adding a gate takes (the board profile already checked with checkBoardModel, checkBoardRevision and checkMemPlus). */
export interface GateInput {
  phoneNumber: unknown;
  masterCode: unknown;
  dksUser: unknown;
  dksPassword: unknown;
  systemFamily: unknown;
  connType?: unknown;
  dksPhone?: unknown;
  netHost?: unknown;
  netPort?: unknown;
  serialDevice?: unknown;
  serialBaud?: unknown;
  bridgeDevice?: unknown;
  boardModel?: BoardModel | null;
  boardRevision?: BoardRevision | null;
  memPlus?: MemPlus | null;
  dkCloudEnabled?: unknown;
  dkCloudEntrySystemId?: unknown;
}

/** The checked link fields stored with a gate (DKS login empty for direct links, target fields null for DKS Cloud). */
interface GateLink {
  user: string;
  pw: string;
  dksPhone: string | null;
  netHost: string | null;
  netPort: number | null;
  serialDevice: string | null;
  serialBaud: number | null;
  bridgeDevice: string | null;
}

/** Synthetic gate keys (gates without a System Phone of their own) start with this prefix. */
export const SYNTHETIC_GATE_PREFIX = '900';

interface GateUserRow {
  username: string;
  email: string | null;
  pending_email: string | null;
  phone: string | null;
  invited: boolean;
  role: GateRole;
  granted_by: string;
  granted_at: string;
  last_sign_in: string | null;
  sso_provider_id: string | null;
  sso_mode: SsoAccessMode;
}
interface GateRow {
  phone: string;
  master_code: string;
  dks_user: string;
  dks_password: string;
  added_by: string;
  added_at: string;
  system_family?: string | null;
  board_info?: BoardInfo | null;
  conn_type?: string | null;
  board_model?: string | null;
  board_revision?: string | null;
  mem_plus?: string | null;
  dk_cloud_enabled?: boolean | null;
  dk_cloud_entry_system_id?: string | null;
  dks_phone?: string | null;
  net_host?: string | null;
  net_port?: number | null;
  serial_device?: string | null;
  serial_baud?: number | null;
  bridge_device?: string | null;
}

const rowConnType = (value: unknown): ConnType => {
  if (!(CONN_TYPES as readonly unknown[]).includes(value)) {
    throw new Error(`Invalid stored conn_type: ${String(value)}`);
  }
  return value as ConnType;
};

const rowSystemFamily = (value: unknown): SystemFamily => {
  if (!isSystemFamily(value)) {
    throw new Error(`Invalid stored system_family: ${String(value)}`);
  }
  return value;
};

/** A stored board_model; unknown values and models of another family read as Not set. */
const rowBoardModel = (value: unknown, models: readonly BoardModelProfile[]): BoardModel | null =>
  models.find((entry) => entry.model === value)?.model ?? null;

/** A stored board_revision; anything but one uppercase letter reads as Unknown. */
const rowBoardRevision = (value: unknown): BoardRevision | null =>
  typeof value === 'string' && REVISION_RE.test(value) ? (value as BoardRevision) : null;

/** A stored mem_plus; anything but 'Y' or 'N', or any value on a family without MemPLUS, reads as Not set. */
const rowMemPlus = (value: unknown, supported: boolean): MemPlus | null =>
  supported && (value === 'Y' || value === 'N') ? value : null;

/** The three profile inputs of a stored gate row of the given family. */
const rowBoardProfile = (
  row: Pick<GateRow, 'board_model' | 'board_revision' | 'mem_plus'>,
  systemFamily: SystemFamily,
): ProfileInputs => ({
  boardModel: rowBoardModel(row.board_model, getFamilyAdapter(systemFamily).models),
  boardRevision: rowBoardRevision(row.board_revision),
  memPlus: rowMemPlus(row.mem_plus, familySupportsMemPlus(systemFamily)),
});

/**
 * Validates and normalizes handshake board metadata (`boardId` = 4-digit system ID reported in the handshake, `fwRev` 0..999, `compatSuffix` <= 8 chars).
 *
 * @param raw - Candidate JSON/JSONB value.
 * @returns Normalized `BoardInfo`, or `null` when absent or invalid.
 */
export function parseBoardInfo(raw: unknown): BoardInfo | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.boardId !== 'number' || typeof obj.fwRev !== 'number') return null;
  const { boardId, fwRev } = obj;
  if (
    !Number.isInteger(boardId) ||
    boardId < 1000 ||
    boardId > 9999 ||
    !Number.isInteger(fwRev) ||
    fwRev < 0 ||
    fwRev > 999
  )
    return null;

  if (
    obj.compatSuffix !== undefined &&
    obj.compatSuffix !== null &&
    typeof obj.compatSuffix !== 'string'
  )
    return null;
  const compatSuffix = typeof obj.compatSuffix === 'string' ? obj.compatSuffix : '';
  if (compatSuffix.length > 8) return null;
  return { boardId, fwRev, compatSuffix };
}

/**
 * Validates an incoming system family value (fail-closed: blank/omitted throws HTTP 400).
 *
 * @param value - Incoming system family value.
 * @returns Validated `SystemFamily`.
 * @throws HTTP 400 when not `'series30'`, `'series4e'` or `'series1812'`.
 */
export function checkSystemFamily(value: unknown): SystemFamily {
  if (!(SYSTEM_FAMILIES as readonly unknown[]).includes(value)) {
    throw httpError('System family must be series30, series4e or series1812', 400);
  }
  return value as SystemFamily;
}

const blankInput = (value: unknown): boolean =>
  value === undefined || value === null || bodyText(value, 'value').trim() === '';
const REVISION_RE = /^[A-Z]$/;

/**
 * Validates a board model against the family's model list (blank = Not set).
 *
 * @param value - Incoming board model.
 * @param models - The family's models (`adapter.models`).
 * @returns The model, or null when blank.
 * @throws HTTP 400 when the model is not one of the family's.
 */
export function checkBoardModel(
  value: unknown,
  models: readonly BoardModelProfile[],
): BoardModel | null {
  if (blankInput(value)) return null;
  const model = models.find((entry) => entry.model === String(value).trim())?.model;
  if (!model) {
    throw httpError(
      models.length
        ? `Board model must be ${models.map((entry) => entry.model).join(', ')}`
        : 'This gate family has no board model',
      400,
    );
  }
  return model;
}

/**
 * Validates a board revision: one letter A-Z, trimmed and upper-cased (blank = Unknown).
 *
 * @param value - Incoming board revision.
 * @returns The revision, or null when blank.
 * @throws HTTP 400 when it is not one letter.
 */
export function checkBoardRevision(value: unknown): BoardRevision | null {
  if (blankInput(value)) return null;
  const revision = String(value).trim().toUpperCase();
  if (!REVISION_RE.test(revision))
    throw httpError('Board revision must be one letter from A to Z', 400);
  return revision as BoardRevision;
}

/**
 * Validates a MemPLUS input: 'Y' or 'N', trimmed and upper-cased (blank = Not set).
 *
 * @param value - Incoming MemPLUS value.
 * @param supported - Whether the gate's family has MemPLUS.
 * @returns The value, or null when blank.
 * @throws HTTP 400 when it is not 'Y' or 'N', or the family has no MemPLUS.
 */
export function checkMemPlus(value: unknown, supported: boolean): MemPlus | null {
  if (blankInput(value)) return null;
  const memPlus = String(value).trim().toUpperCase();
  if (memPlus !== 'Y' && memPlus !== 'N') throw httpError('MemPLUS must be Y or N', 400);
  if (!supported) throw httpError('This gate family has no MemPLUS setting', 400);
  return memPlus;
}

/**
 * The rule between the checked model and revision: board revision floors are per model, so a revision needs a model.
 * (A family without models, Series 1812, therefore takes neither.)
 *
 * @param profile - The checked model and revision.
 * @throws HTTP 400 when a revision is given without a model.
 */
export function checkProfileCombination({
  boardModel,
  boardRevision,
}: Pick<ProfileInputs, 'boardModel' | 'boardRevision'>): void {
  if (boardRevision !== null && boardModel === null)
    throw httpError('A board revision needs a board model', 400);
}

/** The connection types each family can use, and the family name of the refusal text. */
const FAMILY_CONN_TYPES: Record<SystemFamily, { connTypes: readonly ConnType[]; label: string }> = {
  series30: { connTypes: SERIES30_CONN_TYPES, label: 'Series 30' },
  series4e: { connTypes: SERIES4E_CONN_TYPES, label: 'Series 4E' },
  series1812: { connTypes: SERIES1812_CONN_TYPES, label: 'DoorKing 1812' },
};

/**
 * Validates that a connection type is supported for a given gate system family.
 *
 * @param connType - Checked connection type.
 * @param systemFamily - Checked system family.
 * @returns The validated connection type.
 * @throws HTTP 400 when the family cannot use the connection type (e.g. `dks_data_ip` / `dks_voip` on `series1812`,
 * any TCP/IP type on `series4e`).
 */
export function checkConnTypeForFamily(connType: ConnType, systemFamily: SystemFamily): ConnType {
  const { connTypes, label } = FAMILY_CONN_TYPES[systemFamily];
  if (!connTypes.includes(connType)) {
    throw httpError(`Connection type "${connType}" is not supported for ${label} gates`, 400);
  }
  return connType;
}

export const ALREADY_ADDED =
  'This gate is already managed here. Ask one of its gate admins to add you to it.';
const LAST_ADMIN = 'A gate must keep at least one admin. Make someone else an admin first.';

/**
 * Check phone.
 *
 * @param phone - Gate system phone number (digits or formatted).
 * @returns `string` result.
 * @throws HTTP 400 error on invalid input or conflict.
 */
export function checkPhone(phone: unknown): string {
  const phoneKey = phoneDigits(phone);
  if (!/^\d{4,15}$/.test(phoneKey)) throw httpError('Gate phone number must be 4-15 digits');
  return phoneKey;
}
/**
 * Check master code.
 *
 * @param code - Directory code, HTTP status code, or verification code.
 * @returns `string` result.
 * @throws HTTP 400 error on invalid input or conflict.
 */
export function checkMasterCode(code: unknown): string {
  const trimmed = bodyText(code, 'masterCode').trim();
  if (!/^\d{4}$/.test(trimmed)) throw httpError('Master code must be 4 digits');
  return trimmed;
}
/**
 * Check role.
 *
 * @param role - Gate access role (`admin` or `readonly`).
 * @returns `GateRole` result.
 * @throws HTTP 400 error on invalid input or conflict.
 */
export function checkRole(role: unknown): GateRole {
  if (!GATE_ROLES.includes(role as GateRole))
    throw httpError('Role must be admin, editor or readonly');
  return role as GateRole;
}
const checkDksLogin = (user: unknown, password: unknown) => {
  const name = bodyText(user, 'dksUser').trim();
  const secret = bodyText(password, 'dksPassword');
  if (!name || !secret) throw httpError("The gate's DKS user and password are required");
  return { u: name, pw: secret };
};

const blank = (value: unknown): boolean => value === undefined || value === null || value === '';

/**
 * The highest serial baud rate a gate offers: the rate given when a request names none.
 *
 * @param [serialBauds] - The rates the gate offers.
 * @returns The rate, or undefined when it offers none.
 */
export function highestSerialBaud(serialBauds?: readonly number[]): number | undefined {
  return serialBauds?.length ? Math.max(...serialBauds) : undefined;
}

/**
 * Checks the link fields for a connection type: DKS Cloud needs the DKS login (and takes an optional System Phone);
 * network_tcp needs a host (port 1040 on Series-30 / 1500 on 1812 by default); rs232 a device (19200 baud by default).
 * Only the format is checked here; whether the server allows the target is checked against its config by the routes (src/transports).
 *
 * @param input - The given fields.
 * @param connType - The checked connection type.
 * @param systemFamily - The checked hardware system family.
 * @param [serialBauds] - The rates the gate offers: an omitted rate is the highest of them (membership is the routes' test).
 * @returns The fields to store.
 * @throws HTTP 400 on a missing or malformed field.
 */
export function checkGateLink(
  input: Omit<GateInput, 'phoneNumber' | 'masterCode' | 'systemFamily'>,
  connType: ConnType,
  systemFamily: SystemFamily,
  serialBauds?: readonly number[],
  options?: { preserveStoredSerialBaud?: boolean },
): GateLink {
  checkConnTypeForFamily(connType, systemFamily);
  const baudFallback = highestSerialBaud(serialBauds);
  const baudOptions = { preserveStored: Boolean(options?.preserveStoredSerialBaud) };
  const none = {
    user: '',
    pw: '',
    dksPhone: null,
    netHost: null,
    netPort: null,
    serialDevice: null,
    serialBaud: null,
    bridgeDevice: null,
  };
  if (connType === 'network_tcp') {
    return {
      ...none,
      netHost: checkNetHost(input.netHost),
      netPort: checkNetPort(input.netPort, defaultNetPortFor(systemFamily)),
    };
  }
  if (connType === 'rs232') {
    return {
      ...none,
      serialDevice: checkSerialDevice(input.serialDevice),
      serialBaud: checkSerialBaud(input.serialBaud, baudFallback, baudOptions),
    };
  }
  if (connType === 'serial_bridge') {
    return { ...none, bridgeDevice: normalizeDeviceId(input.bridgeDevice) };
  }
  if (isClientConnType(connType))
    return { ...none, serialBaud: checkSerialBaud(input.serialBaud, baudFallback, baudOptions) };
  const login = checkDksLogin(input.dksUser, input.dksPassword);
  return {
    ...none,
    user: login.u,
    pw: login.pw,
    dksPhone: blank(input.dksPhone) ? null : checkPhone(input.dksPhone),
  };
}

/** A pending bridge whose claim code was verified, to be registered to a gate as it is created. */
export interface BridgeClaim {
  id: string;
  spkiBase64: string;
  name: string;
  boardVariant?: BridgeBoardVariant | null;
  keySource?: BridgeKeySource | null;
  firmware?: string | null;
}

/**
 * Registers the claimed bridge to the just-inserted gate (`gate_phone`) and makes it the gate's active bridge.
 * A `serial_bridge` gate can only be created together with its claimed bridge.
 */
async function attachClaimedBridge(
  tx: Store,
  phone: string,
  connType: ConnType,
  link: GateLink,
  admin: string,
  bridge?: BridgeClaim,
): Promise<void> {
  if (connType !== 'serial_bridge') return;
  if (!bridge || bridge.id !== link.bridgeDevice) {
    throw httpError('Claim the bridge for this gate first (bridge ID and claim code).', 400);
  }
  await registerBridgeDevice(tx, { ...bridge, owner: admin, gatePhone: phone });
  await run(tx, 'UPDATE managed_gates SET bridge_device = $2 WHERE phone = $1', [phone, bridge.id]);
}

const DK_CLOUD_ENTRY_ID_RE = /^[0-9]{1,12}$/;

/**
 * Validates a DK Cloud Entry System ID (`1..12` ASCII digits; blank/null/undefined -> `null`).
 *
 * @param value - Candidate entry system ID.
 * @returns Normalized digit string or `null`.
 * @throws HTTP 400 when non-blank and not `1..12` digits.
 */
export function checkDkCloudEntrySystemId(value: unknown): string | null {
  if (blankInput(value)) return null;
  const trimmed = bodyText(value, 'dkCloudEntrySystemId').trim();
  if (!DK_CLOUD_ENTRY_ID_RE.test(trimmed)) {
    throw httpError('DK Cloud Entry System ID must be 1 to 12 digits', 400);
  }
  return trimmed;
}

/**
 * Validates and resolves the DK Cloud overlay fields against the target connection's `supportsDkCloud`
 * capability and optional stored gate state. Enforces the DB biconditional invariant
 * `dkCloudEnabled === (dkCloudEntrySystemId !== null)`.
 */
export function checkDkCloudOverlay(
  input: { dkCloudEnabled?: unknown; dkCloudEntrySystemId?: unknown },
  supportsDkCloud: boolean,
  saved?: { dkCloudEnabled: boolean; dkCloudEntrySystemId?: string },
): { dkCloudEnabled: boolean; dkCloudEntrySystemId: string | null } {
  const rawEnabled = input.dkCloudEnabled;
  if (rawEnabled !== undefined && typeof rawEnabled !== 'boolean') {
    throw httpError('dkCloudEnabled must be true or false', 400);
  }
  const hasId = input.dkCloudEntrySystemId !== undefined;
  const checkedId = hasId ? checkDkCloudEntrySystemId(input.dkCloudEntrySystemId) : undefined;
  if (rawEnabled === true) {
    if (!supportsDkCloud) {
      throw httpError(
        'DK Cloud is only supported for Series 30 gates using a DKS Cloud connection type.',
        400,
      );
    }
    const id = checkedId !== undefined ? checkedId : (saved?.dkCloudEntrySystemId ?? null);
    if (!id) {
      throw httpError('A DK Cloud Entry System ID is required to enable DK Cloud.', 400);
    }
    return { dkCloudEnabled: true, dkCloudEntrySystemId: id };
  }
  if (rawEnabled === false) {
    return { dkCloudEnabled: false, dkCloudEntrySystemId: null };
  }
  if (!supportsDkCloud) {
    if (checkedId) {
      throw httpError(
        'DK Cloud is only supported for Series 30 gates using a DKS Cloud connection type.',
        400,
      );
    }
    return { dkCloudEnabled: false, dkCloudEntrySystemId: null };
  }
  if (hasId) {
    if (!checkedId) {
      if (saved?.dkCloudEnabled) {
        throw httpError('Set dkCloudEnabled to false to disable DK Cloud.', 400);
      }
      return { dkCloudEnabled: false, dkCloudEntrySystemId: null };
    }
    if (!saved?.dkCloudEnabled) {
      throw httpError('Set dkCloudEnabled to true to enable DK Cloud.', 400);
    }
    return { dkCloudEnabled: true, dkCloudEntrySystemId: checkedId };
  }
  const enabled = saved?.dkCloudEnabled === true;
  return {
    dkCloudEnabled: enabled,
    dkCloudEntrySystemId: enabled ? (saved?.dkCloudEntrySystemId ?? null) : null,
  };
}

function throwGateConstraintError(err: unknown): never {
  const pg = err as { code?: string; constraint?: string };
  if (pg?.code === '23505' && pg.constraint?.includes('dk_cloud_entry_system_id')) {
    throw httpError(
      'That DK Cloud Entry System ID is already assigned to another gate.',
      409,
      'DK_CLOUD_ID_CONFLICT',
    );
  }
  if (pg?.code === '23505' && (!pg.constraint || pg.constraint.includes('bridge_device'))) {
    throw httpError('That bridge is already assigned to another gate.', 409);
  }
  if (pg?.code === '23503' && (!pg.constraint || pg.constraint.includes('bridge_device'))) {
    throw httpError('That bridge is not registered to this gate.', 400);
  }
  throw err;
}

const fromRow = (store: Store, row: GateRow): GateRecord => ({
  phoneNumber: row.phone,
  masterCode: decrypt(store, row.master_code),
  dksUser: row.dks_user,
  dksPassword: row.dks_password ? decrypt(store, row.dks_password) : '',
  addedBy: row.added_by,
  addedAt: row.added_at,
  systemFamily: rowSystemFamily(row.system_family),
  boardInfo: parseBoardInfo(row.board_info),
  connType: rowConnType(row.conn_type),
  ...rowBoardProfile(row, rowSystemFamily(row.system_family)),
  dkCloudEnabled: row.dk_cloud_enabled === true,
  ...(row.dk_cloud_entry_system_id && { dkCloudEntrySystemId: row.dk_cloud_entry_system_id }),
  ...(row.dks_phone && { dksPhone: row.dks_phone }),
  ...(row.net_host && { netHost: row.net_host }),
  ...(row.net_port && { netPort: Number(row.net_port) }),
  ...(row.serial_device && { serialDevice: row.serial_device }),
  ...(row.serial_baud && { serialBaud: Number(row.serial_baud) }),
  ...(row.bridge_device && { bridgeDevice: row.bridge_device }),
});

const encryptOrBlank = (store: Store, value: string): string =>
  value ? encrypt(store, value) : '';

/** The board profile a new gate is stored with (each input optional, Not set / Unknown when omitted). */
function profileOf(
  gate: Pick<GateInput, 'boardModel' | 'boardRevision' | 'memPlus'>,
): ProfileInputs {
  const profile = {
    boardModel: gate.boardModel ?? null,
    boardRevision: gate.boardRevision ?? null,
    memPlus: gate.memPlus ?? null,
  };
  checkProfileCombination(profile);
  return profile;
}

/**
 * A new synthetic gate key: 10 digits starting with 900 that no gate uses (as its key or DKS System Phone). For gates
 * without a System Phone of their own (direct links) and the second panel sharing a System ID.
 *
 * @param store - Database store handle.
 * @returns The key.
 */
export async function allocateSyntheticGateKey(store: Store): Promise<string> {
  for (let attempt = 0; attempt < 50; attempt++) {
    const key = `${SYNTHETIC_GATE_PREFIX}${String(randomInt(0, 10_000_000)).padStart(7, '0')}`;
    if (!(await gatePhoneInUse(store, key))) return key;
  }
  throw httpError('Could not allocate a gate key; try again', 503);
}

/**
 * True when some managed gate (staged or verified) already uses phone as its key or DKS System Phone.
 *
 * @param store - Database store handle.
 * @param phone - Digits.
 * @returns Whether it is taken.
 */
export async function gatePhoneInUse(store: Store, phone: string): Promise<boolean> {
  const key = phoneDigits(phone);
  return Boolean(
    await one(store, 'SELECT 1 AS x FROM managed_gates WHERE phone = $1 OR dks_phone = $1', [key]),
  );
}

/**
 * Get gate.
 *
 * @param store - Database store handle.
 * @param phone - Gate system phone number (digits or formatted).
 * @returns Promise resolving to `GateRecord | null`.
 */
export async function getGate(store: Store, phone: string): Promise<GateRecord | null> {
  const row = await one<GateRow>(
    store,
    'SELECT * FROM managed_gates WHERE phone = $1 AND verified = true',
    [phoneDigits(phone)],
  );
  return row ? fromRow(store, row) : null;
}

/**
 * Resolves a gate's `system_family` across BOTH verified and staged (`verified = false`) rows so initial onboarding
 * (`beginAddGate -> recordGateState / applyPull -> confirmGate`) resolves `'series1812'` before verification finishes.
 *
 * @param store - Database store handle.
 * @param phone - Gate system phone number (digits or formatted).
 * @returns Promise resolving to the gate's `SystemFamily`.
 * @throws HTTP 404 when no gate row exists for `phone`.
 */
export async function getGateFamily(store: Store, phone: string): Promise<SystemFamily> {
  const row = await one<{ system_family: string | null }>(
    store,
    'SELECT system_family FROM managed_gates WHERE phone = $1',
    [phoneDigits(phone)],
  );
  if (!row) throw httpError('Gate not found', 404);
  return rowSystemFamily(row.system_family);
}

/**
 * Resolves a gate's `system_family`, decrypted `master_code`, connection/profile metadata, and DK Cloud
 * overlay state across BOTH verified and staged (`verified = false`) rows so working-copy operations
 * (`gate-cache.ts`) work during initial onboarding before `confirmGate`.
 *
 * @param store - Database store handle.
 * @param phone - Gate system phone number (digits or formatted).
 * @returns Promise resolving to gate auth/capability metadata, or `null` when no gate row exists.
 */
export async function getGateAuthMeta(
  store: Store,
  phone: string,
): Promise<
  | ({
      systemFamily: SystemFamily;
      masterCode: string;
      connType: ConnType;
      dkCloudEnabled: boolean;
      dkCloudEntrySystemId: string | null;
    } & ProfileInputs)
  | null
> {
  const row = await one<{
    system_family: string | null;
    master_code: string;
    conn_type: string | null;
    board_model: string | null;
    board_revision: string | null;
    mem_plus: string | null;
    dk_cloud_enabled: boolean | null;
    dk_cloud_entry_system_id: string | null;
  }>(
    store,
    `SELECT system_family, master_code, conn_type, board_model, board_revision, mem_plus,
            dk_cloud_enabled, dk_cloud_entry_system_id
     FROM managed_gates WHERE phone = $1`,
    [phoneDigits(phone)],
  );
  if (!row) return null;
  const systemFamily = rowSystemFamily(row.system_family);
  return {
    systemFamily,
    masterCode: decrypt(store, row.master_code),
    connType: rowConnType(row.conn_type),
    ...rowBoardProfile(row, systemFamily),
    dkCloudEnabled: row.dk_cloud_enabled === true,
    dkCloudEntrySystemId: row.dk_cloud_entry_system_id ?? null,
  };
}

/**
 * Persists handshake board metadata (`boardId`, `fwRev`, `compatSuffix`) onto `managed_gates.board_info` for both
 * staged and verified gates.
 *
 * @param store - Database store handle.
 * @param phone - Gate system phone number (digits or formatted).
 * @param boardInfo - Board metadata to persist, or `null` to clear.
 */
export async function setGateBoardInfo(
  store: Store,
  phone: string,
  boardInfo: BoardInfo | null,
): Promise<void> {
  await run(store, 'UPDATE managed_gates SET board_info = $2 WHERE phone = $1', [
    phoneDigits(phone),
    boardInfo ? JSON.stringify(boardInfo) : null,
  ]);
}

/**
 * Saves a gate's board profile (model, revision, MemPLUS; null clears one) for staged and verified gates. The only
 * writer of the three columns after the gate exists.
 *
 * @param store - Database store handle.
 * @param phone - Gate system phone number (digits or formatted).
 * @param profile - The checked inputs (checkBoardModel, checkBoardRevision, checkMemPlus).
 */
export async function setGateBoardProfile(
  store: Store,
  phone: string,
  profile: ProfileInputs,
): Promise<void> {
  await run(
    store,
    'UPDATE managed_gates SET board_model = $2, board_revision = $3, mem_plus = $4 WHERE phone = $1',
    [phoneDigits(phone), profile.boardModel, profile.boardRevision, profile.memPlus],
  );
}

/**
 * Gate exists.
 *
 * @param store - Database store handle.
 * @param phone - Gate system phone number (digits or formatted).
 * @returns Promise resolving to `true` when the condition holds.
 */
export async function gateExists(store: Store, phone: string): Promise<boolean> {
  return Boolean(
    await one(store, 'SELECT 1 AS x FROM managed_gates WHERE phone = $1 AND verified = true', [
      phoneDigits(phone),
    ]),
  );
}

/**
 * Whether any gate row, confirmed or still being added (verified = false), uses this key.
 *
 * @param store - Database store handle.
 * @param phone - Gate key.
 * @returns `true` when the key is taken.
 */
export async function gateKeyTaken(store: Store, phone: string): Promise<boolean> {
  return Boolean(
    await one(store, 'SELECT 1 AS x FROM managed_gates WHERE phone = $1', [phoneDigits(phone)]),
  );
}

/**
 * Stages a gate in `managed_gates` with `verified = false` (no `gate_access` row yet) so initial pull writes
 * satisfy `managed_gates(phone)` foreign keys while the gate stays invisible to readers until `confirmGate`.
 *
 * @param store - Database store handle.
 * @param gate - Candidate gate credentials and phone number.
 * @param admin - Username of the user adding the gate.
 * @throws HTTP 400 on invalid input, or 409 if the gate is already managed or currently being added.
 */
export async function beginAddGate(
  store: Store,
  gate: GateInput,
  admin: string,
  bridge?: BridgeClaim,
): Promise<void> {
  const phone = checkPhone(gate.phoneNumber);
  const code = checkMasterCode(gate.masterCode);
  const systemFamily = checkSystemFamily(gate.systemFamily);
  const connType = checkConnType(gate.connType);
  const link = checkGateLink(gate, connType, systemFamily);
  const profile = profileOf(gate);
  const overlay = checkDkCloudOverlay(
    gate,
    capabilitiesFor({ systemFamily, connType }, { enable1812Writes: false }).supportsDkCloud,
  );
  const now = new Date().toISOString();
  await transaction(store, async (tx) => {
    let added = 0;
    try {
      added = await run(
        tx,
        `INSERT INTO managed_gates (phone, master_code, dks_user, dks_password, added_by, added_at, verified, conn_type,
        system_family, dks_phone, net_host, net_port, serial_device, serial_baud, board_model, board_revision, mem_plus,
        dk_cloud_enabled, dk_cloud_entry_system_id)
        VALUES ($1, $2, $3, $4, $5, $6, false, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18) ON CONFLICT (phone) DO NOTHING`,
        [
          phone,
          encrypt(tx, code),
          link.user,
          encryptOrBlank(tx, link.pw),
          userKey(admin),
          now,
          connType,
          systemFamily,
          link.dksPhone,
          link.netHost,
          link.netPort,
          link.serialDevice,
          link.serialBaud,
          profile.boardModel,
          profile.boardRevision,
          profile.memPlus,
          overlay.dkCloudEnabled,
          overlay.dkCloudEntrySystemId,
        ],
      );
    } catch (err) {
      throwGateConstraintError(err);
    }
    if (!added) {
      const existing = await one<{ verified: boolean }>(
        tx,
        'SELECT verified FROM managed_gates WHERE phone = $1',
        [phone],
      );
      throw httpError(
        existing?.verified
          ? ALREADY_ADDED
          : 'This gate is already being added. Try again in a moment.',
        409,
      );
    }
    await attachClaimedBridge(tx, phone, connType, link, admin, bridge);
  });
}

/**
 * Marks a staged (`verified = false`) gate as verified and grants `admin` role in one transaction.
 *
 * @param store - Database store handle.
 * @param phone - Gate system phone number.
 * @param admin - Username of the user who added the gate.
 * @returns Promise resolving to the confirmed `GateRecord`.
 * @throws HTTP 409 when no pending gate exists for `phone`.
 */
export async function confirmGate(store: Store, phone: string, admin: string): Promise<GateRecord> {
  const phoneKey = checkPhone(phone);
  const name = userKey(admin);
  const now = new Date().toISOString();
  await transaction(store, async (tx) => {
    const updated = await run(
      tx,
      'UPDATE managed_gates SET verified = true, added_at = $2 WHERE phone = $1 AND verified = false',
      [phoneKey, now],
    );
    if (!updated) throw httpError('Gate add was cancelled or already completed.', 409);
    await run(
      tx,
      `INSERT INTO gate_access (phone, username, role, granted_by, granted_at) VALUES ($1, $2, 'admin', $2, $3)
      ON CONFLICT (phone, username) DO UPDATE SET role = 'admin'`,
      [phoneKey, name, now],
    );
  });
  const gate = await getGate(store, phoneKey);
  if (!gate) throw httpError('Gate not found after update', 500);
  return gate;
}

/**
 * Deletes a staged (`verified = false`) gate row, cascading any staged prefs/board rows. Never touches verified gates.
 *
 * @param store - Database store handle.
 * @param phone - Gate system phone number.
 * @returns Promise resolving to `true` if a pending gate row was removed.
 */
export async function deletePendingGate(store: Store, phone: string): Promise<boolean> {
  const phoneKey = phoneDigits(phone);
  if (!phoneKey) return false;
  return (
    (await run(store, 'DELETE FROM managed_gates WHERE phone = $1 AND verified = false', [
      phoneKey,
    ])) > 0
  );
}

/**
 * Deletes all abandoned staged (`verified = false`) gate rows (cascading staged child rows) and returns their phone numbers.
 *
 * @param store - Database store handle.
 * @returns Promise resolving to the cleaned phone numbers.
 */
export async function cleanupPendingGates(store: Store): Promise<string[]> {
  const rows = await all<{ phone: string }>(
    store,
    'DELETE FROM managed_gates WHERE verified = false RETURNING phone',
  );
  return rows.map((row) => row.phone).sort();
}

/**
 * Adds a gate with `admin` as its first admin. Throws 409 ALREADY_ADDED when it is managed here already.
 *
 * @param store - Database store handle.
 * @param gate - Resolved managed gate record with role and DKS credentials.
 * @param admin - PostgreSQL admin connection config.
 * @returns Promise resolving to `GateRecord`.
 */
export async function registerGate(
  store: Store,
  gate: GateInput,
  admin: string,
  bridge?: BridgeClaim,
): Promise<GateRecord> {
  const phone = checkPhone(gate.phoneNumber);
  const code = checkMasterCode(gate.masterCode);
  const systemFamily = checkSystemFamily(gate.systemFamily);
  const connType = checkConnType(gate.connType);
  const link = checkGateLink(gate, connType, systemFamily);
  const profile = profileOf(gate);
  const overlay = checkDkCloudOverlay(
    gate,
    capabilitiesFor({ systemFamily, connType }, { enable1812Writes: false }).supportsDkCloud,
  );
  const now = new Date().toISOString();
  await transaction(store, async (tx) => {
    let added = 0;
    try {
      added = await run(
        tx,
        `INSERT INTO managed_gates (phone, master_code, dks_user, dks_password, added_by, added_at, conn_type,
        system_family, dks_phone, net_host, net_port, serial_device, serial_baud, board_model, board_revision, mem_plus,
        dk_cloud_enabled, dk_cloud_entry_system_id)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18) ON CONFLICT (phone) DO NOTHING`,
        [
          phone,
          encrypt(tx, code),
          link.user,
          encryptOrBlank(tx, link.pw),
          userKey(admin),
          now,
          connType,
          systemFamily,
          link.dksPhone,
          link.netHost,
          link.netPort,
          link.serialDevice,
          link.serialBaud,
          profile.boardModel,
          profile.boardRevision,
          profile.memPlus,
          overlay.dkCloudEnabled,
          overlay.dkCloudEntrySystemId,
        ],
      );
    } catch (err) {
      throwGateConstraintError(err);
    }
    if (!added) throw httpError(ALREADY_ADDED, 409);
    await run(
      tx,
      `INSERT INTO gate_access (phone, username, role, granted_by, granted_at) VALUES ($1, $2, 'admin', $2, $3)`,
      [phone, userKey(admin), now],
    );
    await attachClaimedBridge(tx, phone, connType, link, admin, bridge);
  });
  const created = await getGate(store, phone);
  if (!created) throw httpError('Gate not found after create', 500);
  return created;
}

/** A gate login change: only the values given change (a blank password keeps the saved one). */
export type GateLoginChange = Partial<Omit<GateInput, 'phoneNumber'>>;

/**
 * The gate's link after a login change: the given values over the saved ones, checked for the resulting type.
 *
 * @param gate - The saved gate.
 * @param change - The given values.
 * @param [serialBauds] - The rates the gate will offer (see checkGateLink).
 * @returns The checked master code, connection type and link fields.
 * @throws HTTP 400 on a missing or malformed field.
 */
export function mergeGateLogin(
  gate: GateRecord,
  change: GateLoginChange,
  serialBauds?: readonly number[],
): {
  code: string;
  type: ConnType;
  link: GateLink;
  dkCloudEnabled: boolean;
  dkCloudEntrySystemId: string | null;
} {
  if (!blank(change.systemFamily) && checkSystemFamily(change.systemFamily) !== gate.systemFamily) {
    throw httpError("A gate's system family cannot be changed after creation", 400);
  }
  const pick = (value: unknown, saved: unknown): unknown => (value === undefined ? saved : value);
  const code = !blank(change.masterCode) ? checkMasterCode(change.masterCode) : gate.masterCode;
  const type = change.connType === undefined ? gate.connType : checkConnType(change.connType);
  const preserveStoredSerialBaud = change.serialBaud === undefined && type === gate.connType;
  const link = checkGateLink(
    {
      dksUser:
        change.dksUser !== undefined ? bodyText(change.dksUser, 'dksUser').trim() : gate.dksUser,
      dksPassword: change.dksPassword
        ? bodyText(change.dksPassword, 'dksPassword')
        : gate.dksPassword,
      dksPhone: pick(change.dksPhone, gate.dksPhone),
      netHost: pick(change.netHost, gate.netHost),
      netPort: pick(change.netPort, gate.netPort),
      serialDevice: pick(change.serialDevice, gate.serialDevice),
      serialBaud: pick(change.serialBaud, gate.serialBaud),
      bridgeDevice: pick(change.bridgeDevice, gate.bridgeDevice),
    },
    type,
    gate.systemFamily,
    serialBauds,
    { preserveStoredSerialBaud },
  );
  if (link.dksPhone === gate.phoneNumber) link.dksPhone = null;
  const overlay = checkDkCloudOverlay(
    change,
    capabilitiesFor(
      { systemFamily: gate.systemFamily, connType: type },
      { enable1812Writes: false },
    ).supportsDkCloud,
    {
      dkCloudEnabled: gate.dkCloudEnabled,
      dkCloudEntrySystemId: gate.dkCloudEntrySystemId,
    },
  );
  return { code, type, link, ...overlay };
}

/**
 * Switching a gate that has no active bridge to `serial_bridge` without naming one picks the gate's only
 * non-revoked bridge, when it owns exactly one.
 *
 * @param store - Database store handle.
 * @param gate - The saved gate.
 * @param change - The requested login change.
 * @returns `change`, with `bridgeDevice` filled in when it could be auto-selected.
 */
export async function withAutoBridge(
  store: Store,
  gate: GateRecord,
  change: GateLoginChange,
): Promise<GateLoginChange> {
  if (change.connType !== 'serial_bridge' || change.bridgeDevice !== undefined || gate.bridgeDevice)
    return change;
  const sole = await soleGateBridge(store, gate.phoneNumber);
  return sole ? { ...change, bridgeDevice: sole } : change;
}

/** True when changing from `current` to `next` enables, disables, or alters the gate's DK Cloud binding. */
export function isCloudBindingChanged(
  current: {
    dkCloudEnabled: boolean;
    dkCloudEntrySystemId?: string | null;
    connType: string;
    dksPhone?: string | null;
    masterCode: string;
    dksUser: string;
  },
  next: {
    dkCloudEnabled: boolean;
    dkCloudEntrySystemId?: string | null;
    connType: string;
    dksPhone?: string | null;
    masterCode: string;
    dksUser: string;
  },
): boolean {
  return (
    (current.dkCloudEnabled &&
      (!next.dkCloudEnabled ||
        (next.dkCloudEntrySystemId ?? null) !== (current.dkCloudEntrySystemId ?? null) ||
        next.connType !== current.connType ||
        (next.dksPhone ?? null) !== (current.dksPhone ?? null) ||
        next.masterCode !== current.masterCode ||
        next.dksUser !== current.dksUser)) ||
    (!current.dkCloudEnabled && next.dkCloudEnabled)
  );
}

/** Options for {@link updateGateLogin}. */
export interface UpdateGateLoginOptions {
  /** Username recorded in History if an expired `transmit_unknown` operation is abandoned. */
  actor?: string;
  /** Clock override for deterministic tests. */
  now?: Date;
}

/**
 * Changes the gate's master code, connection type, DKS login, System Phone and/or direct-link target (only the
 * values given; a blank password keeps the saved one). A direct link stores no DKS login. Under its row lock,
 * calls {@link endOperationForBindingChange} in the same transaction when the DK Cloud binding changes.
 *
 * @param store - Database store handle.
 * @param phone - Gate system phone number (digits or formatted).
 * @param change - The values to change.
 * @param [options] - Optional History actor and clock override.
 * @returns Promise resolving to `GateRecord`.
 * @throws HTTP 404/409 error on missing gate, invalid input, or active DK Cloud operation.
 */
export async function updateGateLogin(
  store: Store,
  phone: string,
  change: GateLoginChange,
  options?: UpdateGateLoginOptions,
): Promise<GateRecord> {
  return transaction(store, async (target): Promise<GateRecord> => {
    await one(target, 'SELECT 1 AS x FROM managed_gates WHERE phone = $1 FOR UPDATE', [
      phoneDigits(phone),
    ]);
    const gate = await getGate(target, phone);
    if (!gate) throw httpError('Gate not found', 404);
    const { code, type, link, dkCloudEnabled, dkCloudEntrySystemId } = mergeGateLogin(
      gate,
      await withAutoBridge(target, gate, change),
    );
    const disablingOverlay = gate.dkCloudEnabled && !dkCloudEnabled;
    const bindingChanged = isCloudBindingChanged(gate, {
      dkCloudEnabled,
      dkCloudEntrySystemId,
      connType: type,
      dksPhone: link.dksPhone,
      masterCode: code,
      dksUser: link.user,
    });
    await endOperationForBindingChange(target, {
      phone: gate.phoneNumber,
      bindingChanged,
      disablingOverlay,
      actor: options?.actor,
      now: options?.now,
    });
    if (type === 'serial_bridge' && link.bridgeDevice) {
      const device = await one<{ revoked_at: string | null; gate_phone: string }>(
        target,
        'SELECT revoked_at, gate_phone FROM bridge_devices WHERE id = $1 FOR UPDATE',
        [link.bridgeDevice],
      );
      if (!device || device.revoked_at !== null) {
        throw httpError('That bridge is not available. Register it on this gate first.', 400);
      }
      if (device.gate_phone !== gate.phoneNumber) {
        throw httpError('That bridge belongs to another gate.', 409);
      }
    }
    try {
      await run(
        target,
        `UPDATE managed_gates SET master_code = $2, dks_user = $3, dks_password = $4, conn_type = $5,
        dks_phone = $6, net_host = $7, net_port = $8, serial_device = $9, serial_baud = $10, bridge_device = $11,
        dk_cloud_enabled = $12, dk_cloud_entry_system_id = $13 WHERE phone = $1`,
        [
          gate.phoneNumber,
          encrypt(target, code),
          link.user,
          encryptOrBlank(target, link.pw),
          type,
          link.dksPhone,
          link.netHost,
          link.netPort,
          link.serialDevice,
          link.serialBaud,
          link.bridgeDevice,
          dkCloudEnabled,
          dkCloudEntrySystemId,
        ],
      );
    } catch (err) {
      throwGateConstraintError(err);
    }
    const updated = await getGate(target, gate.phoneNumber);
    if (!updated) throw httpError('Gate not found after update', 500);
    return updated;
  });
}

/**
 * The user's role on the gate, or null.
 *
 * @param store - Database store handle.
 * @param phone - Gate system phone number (digits or formatted).
 * @param username - Local account username.
 * @returns Promise resolving to `GateRole | null`.
 */
export async function accessOf(
  store: Store,
  phone: string,
  username: string,
): Promise<GateRole | null> {
  const row = await one<{ role: GateRole }>(
    store,
    'SELECT role FROM gate_access WHERE phone = $1 AND username = $2',
    [phoneDigits(phone), userKey(username)],
  );
  return row ? row.role : null;
}

/**
 * The gates the user may open, oldest first: [{ phoneNumber, role, addedAt, connType }].
 *
 * @param store - Database store handle.
 * @param username - Local account username.
 * @returns Promise resolving to `{ phoneNumber: string; role: GateRole; addedAt: string; connType: ConnType }[]`.
 */
export async function userGates(
  store: Store,
  username: string,
): Promise<
  ({
    phoneNumber: string;
    role: GateRole;
    addedAt: string;
    systemFamily: SystemFamily;
    boardInfo: BoardInfo | null;
    connType: ConnType;
    dkCloudEnabled: boolean;
  } & ProfileInputs)[]
> {
  return (
    await all<{
      phone: string;
      system_family: string | null;
      board_info: BoardInfo | null;
      conn_type: string | null;
      role: GateRole;
      added_at: string;
      board_model: string | null;
      board_revision: string | null;
      mem_plus: string | null;
      dk_cloud_enabled: boolean | null;
    }>(
      store,
      `SELECT g.phone, g.system_family, g.board_info, g.conn_type, g.board_model, g.board_revision, g.mem_plus, g.dk_cloud_enabled, a.role, g.added_at
    FROM gate_access a JOIN managed_gates g ON g.phone = a.phone WHERE a.username = $1 AND g.verified = true ORDER BY g.added_at, a.phone`,
      [userKey(username)],
    )
  ).map((row) => ({
    phoneNumber: row.phone,
    role: row.role,
    addedAt: row.added_at,
    systemFamily: rowSystemFamily(row.system_family),
    boardInfo: parseBoardInfo(row.board_info),
    connType: rowConnType(row.conn_type),
    ...rowBoardProfile(row, rowSystemFamily(row.system_family)),
    dkCloudEnabled: row.dk_cloud_enabled === true,
  }));
}

function formatResidentPhone(areaCode: string, phoneNumber: string): string {
  if (!phoneNumber.trim()) return '';
  const digits = `${areaCode}${phoneNumber}`.replace(/\D/g, '');
  if (!digits) return '';
  if (digits.length === 10) return `+1${digits}`;
  if (digits.length === 11 && digits.startsWith('1')) return `+${digits}`;
  return digits;
}

/**
 * Everyone with access to the gate, admins first.
 *
 * @param store - Database store handle.
 * @param phone - Gate system phone number (digits or formatted).
 * @returns Promise resolving to `GateUser[]`.
 */
export async function gateUsers(store: Store, phone: string): Promise<GateUser[]> {
  const phoneKey = phoneDigits(phone);
  const rows = await all<GateUserRow>(
    store,
    `SELECT a.username, u.email, u.pending_email, u.phone, u.password_hash = '!' AS invited, a.role, a.granted_by, a.granted_at, u.last_sign_in,
        a.sso_provider_id, a.sso_mode
      FROM gate_access a JOIN users u ON u.username = a.username WHERE a.phone = $1 ORDER BY a.role, a.username`,
    [phoneKey],
  );
  const usernames = rows.map((row) => row.username);
  const ssoByUser = new Map<string, string[]>();
  const passkeyByUser = new Map<string, number>();
  const biometricByUser = new Map<string, number>();
  const portalUnitsByUser = new Map<string, string[]>();
  const residentPhoneByCode = new Map<string, string>();
  if (usernames.length) {
    const [ids, passkeys, biometrics, portals] = await Promise.all([
      all<{ username: string; provider: string }>(
        store,
        'SELECT username, provider FROM user_identities WHERE username = ANY($1::text[]) ORDER BY provider',
        [usernames],
      ),
      all<{ username: string; n: number }>(
        store,
        'SELECT username, COUNT(*)::int AS n FROM passkeys WHERE username = ANY($1::text[]) GROUP BY username',
        [usernames],
      ),
      all<{ username: string; n: number }>(
        store,
        'SELECT username, COUNT(*)::int AS n FROM biometric_keys WHERE username = ANY($1::text[]) GROUP BY username',
        [usernames],
      ),
      all<{ username: string; code: string }>(
        store,
        'SELECT username, code FROM resident_portal WHERE phone = $1 AND enabled = TRUE AND username = ANY($2::text[]) ORDER BY code',
        [phoneKey, usernames],
      ),
    ]);
    for (const id of ids) {
      const list = ssoByUser.get(id.username) || [];
      if (!list.includes(id.provider)) list.push(id.provider);
      ssoByUser.set(id.username, list);
    }
    for (const row of passkeys) passkeyByUser.set(row.username, Number(row.n) || 0);
    for (const row of biometrics) biometricByUser.set(row.username, Number(row.n) || 0);
    for (const row of portals) {
      const list = portalUnitsByUser.get(row.username) || [];
      list.push(row.code);
      portalUnitsByUser.set(row.username, list);
    }
    const portalCodes = [...new Set(portals.map((row) => row.code))];
    if (portalCodes.length) {
      const residentRows = await all<{
        directory_code: string;
        area_code: string;
        phone_number: string;
      }>(
        store,
        `SELECT directory_code, area_code, phone_number FROM gate_residents
          WHERE phone = $1
            AND (
              directory_code = ANY($2::text[])
              OR COALESCE(NULLIF(ltrim(regexp_replace(directory_code, '[^0-9]', '', 'g'), '0'), ''), '0') = ANY($2::text[])
            )
          ORDER BY seq`,
        [phoneKey, portalCodes],
      );
      for (const res of residentRows) {
        const formatted = formatResidentPhone(res.area_code || '', res.phone_number || '');
        if (!formatted) continue;
        const key = noteKey(res.directory_code);
        if (key && !residentPhoneByCode.has(key)) residentPhoneByCode.set(key, formatted);
      }
    }
  }
  return rows.map((row) => {
    const portalUnits = portalUnitsByUser.get(row.username) || [];
    const linkedPhone = !row.phone
      ? portalUnits.map((code) => residentPhoneByCode.get(code) || '').find(Boolean) || ''
      : '';
    return {
      username: row.username,
      email: row.email || '',
      pendingEmail: row.pending_email || '',
      phone: row.phone || linkedPhone,
      invited: row.invited,
      role: row.role,
      grantedBy: row.granted_by,
      grantedAt: row.granted_at,
      lastSignIn: row.last_sign_in,
      ssoProviders: ssoByUser.get(row.username) || [],
      ssoProviderId: row.sso_provider_id ?? null,
      ssoMode: row.sso_mode || 'off',
      passkeyCount: passkeyByUser.get(row.username) ?? 0,
      biometricKeyCount: biometricByUser.get(row.username) ?? 0,
      portalUnits,
    };
  });
}

/**
 * Gate admins who should receive Web Push / FCM gate alerts (push alerts enabled for `category`, or any category
 * when omitted, and at least one push subscription or FCM token).
 *
 * @param store - Database store handle.
 * @param phone - Gate system phone number (digits or formatted).
 * @param [category] - Specific alert category to filter by.
 * @returns Promise resolving to admin usernames.
 */
export async function pushAlertRecipients(
  store: Store,
  phone: string,
  category?: AlertCategory,
): Promise<string[]> {
  const rows = await all<{ username: string; notify_alerts: boolean; alert_prefs: unknown }>(
    store,
    `SELECT DISTINCT a.username, u.notify_alerts, u.alert_prefs FROM gate_access a
      JOIN users u ON u.username = a.username
      WHERE a.phone = $1 AND a.role = 'admin'
        AND (
          EXISTS (SELECT 1 FROM push_subscriptions p WHERE p.username = a.username)
          OR EXISTS (SELECT 1 FROM fcm_tokens f WHERE f.username = a.username)
        )`,
    [phoneDigits(phone)],
  );
  return rows
    .filter((row) => {
      const prefs = normalizeAlertPrefs(row.alert_prefs, row.notify_alerts);
      return category ? prefs[category].push : ALERT_CATEGORIES.some((cat) => prefs[cat].push);
    })
    .map((row) => row.username);
}

/**
 * Every user with access to `phone` (staff or resident) who has at least one registered Android FCM token.
 */
export async function fcmGateRecipients(store: Store, phone: string): Promise<string[]> {
  const rows = await all<{ username: string }>(
    store,
    `SELECT DISTINCT a.username FROM gate_access a
      WHERE a.phone = $1
        AND EXISTS (SELECT 1 FROM fcm_tokens f WHERE f.username = a.username)`,
    [phoneDigits(phone)],
  );
  return rows.map((row) => row.username);
}

/**
 * Shares the gate with an existing user (matched by username, confirmed email, or pending email).
 * 404 when there is no such user, 409 when they already have access.
 *
 * @param store - Database store handle.
 * @param phone - Gate system phone number (digits or formatted).
 * @param username - Local account username or email address.
 * @param role - Gate access role (`admin`, `editor`, or `readonly`).
 * @param by - Username of the user performing the action.
 * @returns Promise resolving to the matched account's canonical username.
 * @throws HTTP 400/404/409 error on invalid input or conflict.
 */
export async function grantAccess(
  store: Store,
  phone: string,
  username: string,
  role: unknown,
  by: string,
): Promise<string> {
  const phoneKey = phoneDigits(phone);
  const lookup = userKey(username);
  const checkedRole = checkRole(role);
  const found = lookup
    ? await one<{ username: string }>(
        store,
        "SELECT username FROM users WHERE username = $1 OR (email IS NOT NULL AND LOWER(email) = $1 AND password_hash <> '!') LIMIT 1",
        [lookup],
      )
    : null;
  if (!found) throw httpError(`There is no user "${lookup}"`, 404);
  const name = found.username;
  const added = await run(
    store,
    `INSERT INTO gate_access (phone, username, role, granted_by, granted_at) VALUES ($1, $2, $3, $4, $5)
    ON CONFLICT (phone, username) DO UPDATE SET role = excluded.role, granted_by = excluded.granted_by, granted_at = excluded.granted_at
    WHERE gate_access.role = 'resident'`,
    [phoneKey, name, checkedRole, userKey(by), new Date().toISOString()],
  );
  if (!added) {
    const existing = await accessOf(store, phoneKey, name);
    throw httpError(
      `"${name}" already has access to this gate (${existing === 'admin' ? 'admin' : existing === 'editor' ? 'editor' : 'read only'})`,
      409,
    );
  }
  return name;
}

/**
 * Admins of the gate, locked until the transaction ends so two changes can't remove the last two admins at once.
 *
 * @param tx - Active database transaction store.
 * @param phone - Gate system phone number (digits or formatted).
 * @returns Promise resolving to the operation result.
 */
const lockedAdmins = async (tx: Store, phone: string) => {
  await one(tx, 'SELECT 1 AS x FROM managed_gates WHERE phone = $1 FOR UPDATE', [phone]);
  return (
    await all<{ username: string }>(
      tx,
      "SELECT username FROM gate_access WHERE phone = $1 AND role = 'admin'",
      [phone],
    )
  ).map((row) => row.username);
};

/**
 * Set role. Preserves any existing `resident_portal` bindings when converting between `resident` and staff roles.
 * Assigning `'resident'` requires the user to already have an enabled `resident_portal` unit on this gate.
 *
 * @param store - Database store handle.
 * @param phone - Gate system phone number (digits or formatted).
 * @param username - Local account username.
 * @param role - Gate access role (`admin`, `editor`, `readonly`, or `resident` for linked portal users).
 */
export async function setRole(
  store: Store,
  phone: string,
  username: string,
  role: unknown,
): Promise<void> {
  const phoneKey = phoneDigits(phone);
  const name = userKey(username);
  const checkedRole: GateRole = role === 'resident' ? 'resident' : checkRole(role);
  await transaction(store, async (tx) => {
    const admins = await lockedAdmins(tx, phoneKey);
    if (checkedRole !== 'admin' && admins.length === 1 && admins[0] === name)
      throw httpError(LAST_ADMIN, 409);
    if (checkedRole === 'resident') {
      const hasPortal = Boolean(
        await one(
          tx,
          'SELECT 1 AS x FROM resident_portal WHERE phone = $1 AND username = $2 AND enabled = TRUE LIMIT 1',
          [phoneKey, name],
        ),
      );
      if (!hasPortal) {
        throw httpError(
          'Role "resident" is only available for users with an enabled resident portal unit on this gate.',
          400,
        );
      }
    }
    const updated =
      checkedRole === 'resident'
        ? await run(
            tx,
            "UPDATE gate_access SET role = $3, sso_provider_id = NULL, sso_mode = 'off' WHERE phone = $1 AND username = $2",
            [phoneKey, name, checkedRole],
          )
        : await run(tx, 'UPDATE gate_access SET role = $3 WHERE phone = $1 AND username = $2', [
            phoneKey,
            name,
            checkedRole,
          ]);
    if (!updated) {
      throw httpError(`"${name}" has no access to this gate`, 404);
    }
  });
}

/**
 * Takes the user off the gate (also how a user leaves a gate).
 *
 * @param store - Database store handle.
 * @param phone - Gate system phone number (digits or formatted).
 * @param username - Local account username.
 */
export async function revokeAccess(
  store: Store,
  phone: string,
  username: string,
  opts: { actorIsServerAdmin?: boolean } = {},
): Promise<{ portalDeactivated: boolean; userDeleted: boolean }> {
  const phoneKey = phoneDigits(phone);
  const name = userKey(username);
  return transaction(store, async (tx) => {
    // Global lock order (A4-04): managed_gates -> resident_portal -> users -> gate_share_invites.
    const admins = await lockedAdmins(tx, phoneKey);
    const portalRows = await all<{ code: string }>(
      tx,
      'SELECT code FROM resident_portal WHERE phone = $1 AND username = $2 ORDER BY code FOR UPDATE',
      [phoneKey, name],
    );
    const targetUser = await one<{ username: string; is_server_admin: boolean }>(
      tx,
      'SELECT username, is_server_admin FROM users WHERE username = $1 FOR UPDATE',
      [name],
    );
    if (admins.length === 1 && admins[0] === name) throw httpError(LAST_ADMIN, 409);
    const accessRow = await one<{ role: GateRole }>(
      tx,
      'SELECT role FROM gate_access WHERE phone = $1 AND username = $2',
      [phoneKey, name],
    );
    if (!accessRow) {
      throw httpError(`"${name}" has no access to this gate`, 404);
    }
    const prevRole = accessRow.role;
    const hadPortal = portalRows.length > 0;
    const otherAccess = await one(
      tx,
      'SELECT 1 AS x FROM gate_access WHERE username = $1 AND phone <> $2 LIMIT 1',
      [name, phoneKey],
    );
    const otherPortal = await one(
      tx,
      'SELECT 1 AS x FROM resident_portal WHERE username = $1 AND enabled = TRUE AND phone <> $2 LIMIT 1',
      [name, phoneKey],
    );
    const sharedAcrossGates = Boolean(otherAccess || otherPortal);
    const willDeleteUser = (prevRole === 'resident' || hadPortal) && !sharedAcrossGates;
    if (
      targetUser?.is_server_admin &&
      (opts.actorIsServerAdmin === false || (willDeleteUser && !opts.actorIsServerAdmin))
    ) {
      throw httpError(
        'Only a server administrator can remove or delete a server administrator account.',
        403,
        'SERVER_ADMIN_REQUIRED',
      );
    }
    await run(tx, 'DELETE FROM gate_access WHERE phone = $1 AND username = $2', [phoneKey, name]);
    const portalCleared = hadPortal
      ? await run(
          tx,
          'UPDATE resident_portal SET enabled = FALSE, username = NULL WHERE phone = $1 AND username = $2',
          [phoneKey, name],
        )
      : 0;
    if (hadPortal) {
      await revokePendingPortalInvites(
        tx,
        phoneKey,
        portalRows.map((r) => r.code),
      );
    }
    await run(
      tx,
      `UPDATE gate_share_invites
       SET status = 'revoked', responded_at = now()
       WHERE phone = $1
         AND status = 'pending'
         AND (target_username = $2 OR invited_by_user = $2)`,
      [phoneKey, name],
    );
    if (willDeleteUser) {
      await deleteUserCompletely(tx, name);
      return { portalDeactivated: portalCleared > 0, userDeleted: true };
    }
    await run(tx, 'UPDATE sessions SET gate = NULL WHERE username = $1 AND gate = $2', [
      name,
      phoneKey,
    ]);
    return { portalDeactivated: portalCleared > 0, userDeleted: false };
  });
}

/**
 * Makes the user admin of every gate that has no admin (the first account, and the CLI's create-admin). Returns
 * the phone numbers.
 *
 * @param store - Database store handle.
 * @param username - Local account username.
 * @returns Promise resolving to `string[]`.
 */
export async function adoptAdminlessGates(store: Store, username: string): Promise<string[]> {
  const name = userKey(username);
  const now = new Date().toISOString();
  return transaction(store, async (tx) => {
    const phones = (
      await all<{ phone: string }>(
        tx,
        `SELECT phone FROM managed_gates g WHERE g.verified = true AND NOT EXISTS
      (SELECT 1 FROM gate_access a WHERE a.phone = g.phone AND a.role = 'admin') ORDER BY phone FOR UPDATE`,
      )
    ).map((row) => row.phone);
    for (const phone of phones) {
      await run(
        tx,
        `INSERT INTO gate_access (phone, username, role, granted_by, granted_at) VALUES ($1, $2, 'admin', $2, $3)
        ON CONFLICT (phone, username) DO UPDATE SET role = 'admin'`,
        [phone, name, now],
      );
    }
    return phones;
  });
}

/**
 * True when the user has no staff role (`admin`, `editor`, or `readonly`) on any gate (i.e., resident-only account).
 *
 * @param store - Database store handle.
 * @param username - Local account username.
 * @returns Promise resolving to `boolean`.
 */
export async function isResidentOnlyUser(store: Store, username: string): Promise<boolean> {
  const name = userKey(username);
  const staff = await one(
    store,
    "SELECT 1 AS x FROM gate_access WHERE username = $1 AND role IN ('admin', 'editor', 'readonly') LIMIT 1",
    [name],
  );
  if (staff) return false;
  const res = await one(
    store,
    "SELECT 1 AS x FROM gate_access WHERE username = $1 AND role = 'resident' LIMIT 1",
    [name],
  );
  return Boolean(res);
}

// Deletes a gate and all dependent rows via PostgreSQL ON DELETE CASCADE / SET NULL (sessions.gate).
export async function deleteGateData(
  store: Store,
  phoneNumber: string,
): Promise<{ managedGates: number; userIdentities: number }> {
  const phoneKey = phoneDigits(phoneNumber);
  if (!phoneKey) throw httpError('Gate phone number required');
  return transaction(store, async (tx) => {
    const userIdentities = await run(
      tx,
      'DELETE FROM user_identities WHERE provider IN (SELECT id FROM gate_sso_providers WHERE phone = $1)',
      [phoneKey],
    );
    const managedGates = await run(tx, 'DELETE FROM managed_gates WHERE phone = $1', [phoneKey]);
    return { managedGates, userIdentities };
  });
}
