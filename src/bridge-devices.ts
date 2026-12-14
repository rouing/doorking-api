/**
 * @module src/bridge-devices
 *
 * Persistent registry for DoorKing ESP32-P4 Serial Bridge devices (`bridge_devices`),
 * device-ID / claim-code normalization & hashing (`DC-3`, `DC-15`, `DC-27`, `SB-33`),
 * hardware-identity sync (`DB-10`, `SB-34`), gate-selection validation (`SB-5`), and
 * last-known LoRa radio settings (`DB-4`).
 */
import crypto from 'node:crypto';
import { all, one, run, transaction, type Store } from './db.ts';
import { httpError } from './errors.ts';
import { userKey } from './users.ts';

export type BridgeBoardVariant = 'p4-eth' | 'p4-wifi6';
export type BridgeKeySource = 'ecdsa_efuse' | 'nvs_sw';
export type BridgeLinkType = 'ethernet' | 'wifi';
export type BridgeDeviceState = 'unassigned' | 'assigned' | 'revoked';
export type BridgeRadioState = 'ok' | 'busy' | 'unknown' | 'updating' | 'replug_needed';
export type RadioSettingsSource = 'read' | 'set';

export interface RadioSettingsValues {
  sf?: number;
  bw?: number;
  cr?: number;
  pwr?: number;
  netId?: number;
  txCh?: number;
  rxCh?: number;
  addr?: number;
  lbt?: number;
  key?: number;
}

export interface StickUpdateState {
  state: string;
  image: string | null;
  stickPresent: boolean;
  blocksDone: number;
  blocks: number;
  result?: string;
  block?: number;
  finalLine?: string;
  statusSeen?: number[];
  inUpdateMode?: boolean;
}

export interface BridgeDeviceInfo {
  id: string;
  displayId: string;
  name: string;
  state: BridgeDeviceState;
  online: boolean;
  serialReady: boolean | null;
  boardVariant: BridgeBoardVariant | null;
  chipRev: string | null;
  keySource: BridgeKeySource | null;
  connectedSince: string | null;
  lastSeenAt: string | null;
  firmware: string | null;
  link: BridgeLinkType | null;
  wifiRssi: number | null;
  uptimeS: number | null;
  serialBaud: number | null;
  counters: { rxBytes: number; txBytes: number; dropped: number } | null;
  registeredBy: string;
  registeredAt: string;
  revokedAt: string | null;
  radio: BridgeRadioState | null;
  features: string[] | null;
  adminInFlight: string | null;
  stickUpdate: StickUpdateState | null;
}

export interface BridgeDeviceRow {
  id: string;
  public_key_spki: string;
  name: string;
  owner: string | null;
  registered_by: string;
  registered_at: string;
  revoked_at: string | null;
  revoked_by: string | null;
  firmware: string | null;
  last_seen_at: string | null;
  board_variant: BridgeBoardVariant | null;
  key_source: BridgeKeySource | null;
  radio_settings: RadioSettingsValues | null;
  radio_settings_at: string | null;
  radio_settings_source: RadioSettingsSource | null;
  gate_phone?: string | null;
}

const DEVICE_ID_RE = /^[0-9a-f]{16}$/;
const CLAIM_CODE_CLEAN_RE = /^[0-9A-HJKMNP-TV-Z]{8}$/;

/** Computes the 16-char lowercase hex device ID from an SPKI DER public key (`DC-3`). */
export function deviceIdOf(spkiDer: Uint8Array): string {
  return crypto.createHash('sha256').update(spkiDer).digest().subarray(0, 8).toString('hex');
}

/** Formats a 16-char device ID as `xxxx-xxxx-xxxx-xxxx` for display (`DC-3`). */
export function displayIdOf(id: string): string {
  return `${id.slice(0, 4)}-${id.slice(4, 8)}-${id.slice(8, 12)}-${id.slice(12, 16)}`;
}

/** Normalizes a user-entered bridge device ID or throws the `AC-17` 400 error. */
export function normalizeDeviceId(input: unknown): string {
  const clean = String(input ?? '').trim().replace(/[-\s]/g, '').toLowerCase();
  if (!DEVICE_ID_RE.test(clean)) {
    throw httpError('Enter the 16-character bridge ID shown by the device (digits 0-9 and letters a-f).');
  }
  return clean;
}

/** Normalizes a user-entered Crockford Base32 claim code to canonical `XXXX-XXXX` or throws the `AC-17` 400 error. */
export function normalizeClaimCode(input: unknown): string {
  const clean = String(input ?? '').trim().replace(/[-\s]/g, '').toUpperCase();
  if (!CLAIM_CODE_CLEAN_RE.test(clean)) {
    throw httpError('Enter the 8-character claim code shown by the bridge (format XXXX-XXXX, Crockford Base32).');
  }
  return `${clean.slice(0, 4)}-${clean.slice(4)}`;
}

/** Computes the `DC-15` / `DC-27` / `SB-33` claim-code hash (`64` lowercase hex). */
export function claimCodeHashOf(deviceId: string, canonicalClaimCode: string): string {
  return crypto
    .createHash('sha256')
    .update(`dks-claim-v1\n${deviceId}\n${canonicalClaimCode}`, 'utf8')
    .digest('hex');
}

/** Derives `BridgeDeviceState` from a database row (`DB-3`). */
export function bridgeStateOf(row: Pick<BridgeDeviceRow, 'revoked_at' | 'gate_phone'>): BridgeDeviceState {
  if (row.revoked_at) return 'revoked';
  if (row.gate_phone) return 'assigned';
  return 'unassigned';
}

const SELECT_BRIDGE_COLS = `b.id, b.public_key_spki, b.name, b.owner, b.registered_by, b.registered_at,
  b.revoked_at, b.revoked_by, b.firmware, b.last_seen_at, b.board_variant, b.key_source,
  b.radio_settings, b.radio_settings_at, b.radio_settings_source`;

/** Registers (claims) a bridge device in `bridge_devices` (`DB-1`, `DB-3`, `DB-10`, `AC-3`, `AC-17`). */
export async function registerBridgeDevice(
  store: Store,
  params: {
    id: string;
    spkiBase64: string;
    name: string;
    owner: string;
    boardVariant?: BridgeBoardVariant | null;
    keySource?: BridgeKeySource | null;
    firmware?: string | null;
  },
): Promise<BridgeDeviceRow> {
  const owner = userKey(params.owner);
  const name = String(params.name ?? '').trim();
  const boardVariant = params.boardVariant ?? null;
  const keySource = params.keySource ?? null;
  const firmware = params.firmware ?? null;

  return transaction(store, async (tx) => {
    const existing = await one<BridgeDeviceRow>(
      tx,
      `SELECT ${SELECT_BRIDGE_COLS},
              (SELECT g.phone FROM managed_gates g WHERE g.bridge_device = b.id LIMIT 1) AS gate_phone
         FROM bridge_devices b
        WHERE b.id = $1
        FOR UPDATE`,
      [params.id],
    );

    if (existing) {
      if (existing.revoked_at) {
        throw httpError('This bridge was revoked. Whoever revoked it can forget it; it can then be registered again.', 409);
      }
      if (existing.owner !== null || existing.gate_phone) {
        throw httpError(
          'This bridge is already registered. If it should be yours, ask whoever registered it to forget it, or revoke it from the gate it serves.',
          409,
        );
      }
      const updated = await one<BridgeDeviceRow>(
        tx,
        `UPDATE bridge_devices
            SET public_key_spki = $2,
                name = $3,
                owner = $4,
                registered_by = $4,
                registered_at = NOW(),
                firmware = $5,
                last_seen_at = NOW(),
                board_variant = $6,
                key_source = $7,
                radio_settings = NULL,
                radio_settings_at = NULL,
                radio_settings_source = NULL
          WHERE id = $1
        RETURNING *`,
        [params.id, params.spkiBase64, name, owner, firmware, boardVariant, keySource],
      );
      return { ...updated!, gate_phone: null };
    }

    try {
      const inserted = await one<BridgeDeviceRow>(
        tx,
        `INSERT INTO bridge_devices
           (id, public_key_spki, name, owner, registered_by, registered_at, firmware, last_seen_at, board_variant, key_source)
         VALUES ($1, $2, $3, $4, $4, NOW(), $5, NOW(), $6, $7)
         RETURNING *`,
        [params.id, params.spkiBase64, name, owner, firmware, boardVariant, keySource],
      );
      return { ...inserted!, gate_phone: null };
    } catch (err) {
      if ((err as { code?: string })?.code === '23505') {
        throw httpError('This bridge was just registered by someone else.', 409);
      }
      throw err;
    }
  });
}

/**
 * Syncs `board_variant`, `key_source`, and `firmware` on `hello` (`DB-10`, `SB-34`).
 * Persists missing values and detects stored vs reported `boardVariant` mismatch without overwriting a differing stored variant.
 */
export async function syncBridgeHardwareIdentity(
  store: Store,
  id: string,
  identity: {
    boardVariant?: BridgeBoardVariant | null;
    keySource?: BridgeKeySource | null;
    firmware?: string | null;
  },
): Promise<{ mismatch: boolean; storedVariant: BridgeBoardVariant | null; reportedVariant: BridgeBoardVariant | null }> {
  const row = await one<Pick<BridgeDeviceRow, 'board_variant' | 'key_source' | 'firmware'>>(
    store,
    'SELECT board_variant, key_source, firmware FROM bridge_devices WHERE id = $1',
    [id],
  );
  const reportedVariant = identity.boardVariant ?? null;
  if (!row) {
    return { mismatch: false, storedVariant: null, reportedVariant };
  }

  const mismatch = row.board_variant !== null && reportedVariant !== null && row.board_variant !== reportedVariant;
  const nextVariant = row.board_variant ?? reportedVariant;
  const nextKeySource = identity.keySource ?? row.key_source;
  const nextFirmware = identity.firmware ?? row.firmware;

  if (nextVariant !== row.board_variant || nextKeySource !== row.key_source || nextFirmware !== row.firmware) {
    await run(
      store,
      `UPDATE bridge_devices
          SET board_variant = $2,
              key_source = $3,
              firmware = $4
        WHERE id = $1`,
      [id, nextVariant, nextKeySource, nextFirmware],
    );
  }

  return { mismatch, storedVariant: row.board_variant, reportedVariant };
}

/** Lists bridge devices owned by `username` that no gate refers to (`AC-2`). */
export async function listOwnedBridges(store: Store, username: string): Promise<BridgeDeviceRow[]> {
  return all<BridgeDeviceRow>(
    store,
    `SELECT ${SELECT_BRIDGE_COLS}, NULL::text AS gate_phone
       FROM bridge_devices b
      WHERE b.owner = $1
        AND NOT EXISTS (SELECT 1 FROM managed_gates g WHERE g.bridge_device = b.id)
      ORDER BY b.registered_at DESC, b.id ASC`,
    [userKey(username)],
  );
}

/** Loads a single bridge device by ID along with its assigned gate phone if any. */
export async function getBridgeDevice(store: Store, id: string): Promise<BridgeDeviceRow | null> {
  const row = await one<BridgeDeviceRow>(
    store,
    `SELECT ${SELECT_BRIDGE_COLS}, g.phone AS gate_phone
       FROM bridge_devices b
       LEFT JOIN managed_gates g ON g.bridge_device = b.id
      WHERE b.id = $1`,
    [id],
  );
  return row ?? null;
}

/** Renames a bridge device (`AC-4`, `AC-8`). */
export async function renameBridgeDevice(store: Store, id: string, name: string): Promise<BridgeDeviceRow | null> {
  const clean = String(name ?? '').trim();
  const updated = await one<BridgeDeviceRow>(
    store,
    `UPDATE bridge_devices SET name = $2 WHERE id = $1 RETURNING *`,
    [id, clean],
  );
  if (!updated) return null;
  const gate = await one<{ phone: string }>(store, 'SELECT phone FROM managed_gates WHERE bridge_device = $1', [id]);
  return { ...updated, gate_phone: gate?.phone ?? null };
}

/** Deletes an unassigned or revoked bridge device owned by `owner` (`AC-5`, `AC-17`). */
export async function forgetBridgeDevice(store: Store, id: string, owner: string): Promise<boolean> {
  const row = await getBridgeDevice(store, id);
  if (!row || row.owner !== userKey(owner)) return false;
  if (row.gate_phone) {
    throw httpError('This bridge serves a gate. Choose another connection for that gate first.', 409);
  }
  try {
    const count = await run(store, 'DELETE FROM bridge_devices WHERE id = $1 AND owner = $2', [id, userKey(owner)]);
    return count > 0;
  } catch (err) {
    if ((err as { code?: string })?.code === '23503') {
      throw httpError('This bridge serves a gate. Choose another connection for that gate first.', 409);
    }
    throw err;
  }
}

/** Marks a bridge device as revoked and sets `owner` to the revoking admin (`AC-10`). */
export async function revokeBridgeDevice(store: Store, id: string, actor: string): Promise<BridgeDeviceRow | null> {
  const who = userKey(actor);
  const updated = await one<BridgeDeviceRow>(
    store,
    `UPDATE bridge_devices
        SET revoked_at = COALESCE(revoked_at, NOW()),
            revoked_by = COALESCE(revoked_by, $2),
            owner = $2
      WHERE id = $1
      RETURNING *`,
    [id, who],
  );
  if (!updated) return null;
  const gate = await one<{ phone: string }>(store, 'SELECT phone FROM managed_gates WHERE bridge_device = $1', [id]);
  return { ...updated, gate_phone: gate?.phone ?? null };
}

/** Transfers ownership of a bridge device (`SB-6`). */
export async function setBridgeOwner(store: Store, id: string, owner: string | null): Promise<void> {
  await run(store, 'UPDATE bridge_devices SET owner = $2 WHERE id = $1', [id, owner ? userKey(owner) : null]);
}

/** Updates `last_seen_at` (and optionally `firmware`) at most once per minute (`DB-3`). */
export async function touchBridgeSeen(
  store: Store,
  id: string,
  firmware?: string | null,
  now = Date.now(),
): Promise<boolean> {
  const ts = new Date(now).toISOString();
  const count = await run(
    store,
    `UPDATE bridge_devices
        SET last_seen_at = $2::timestamptz,
            firmware = COALESCE($3, firmware)
      WHERE id = $1
        AND (last_seen_at IS NULL OR last_seen_at <= $2::timestamptz - INTERVAL '60 seconds')`,
    [id, ts, firmware ?? null],
  );
  return count > 0;
}

/**
 * Validates whether a gate may choose `id` as its `serial_bridge` device (`SB-5`).
 * Returns `{ status, message }` when refused, or `null` when allowed.
 */
export async function bridgeChoiceRefusal(
  store: Store,
  id: unknown,
  opts: { user: string; phone?: string | null; bridgeEnabled?: boolean },
): Promise<{ status: number; message: string } | null> {
  if (opts.bridgeEnabled === false) {
    return { status: 403, message: 'Serial bridge gate connections are turned off on this server' };
  }
  const clean = String(id ?? '').trim().replace(/[-\s]/g, '').toLowerCase();
  if (!DEVICE_ID_RE.test(clean)) {
    return { status: 400, message: 'Choose a bridge device (its 16-character ID).' };
  }
  const row = await getBridgeDevice(store, clean);
  if (!row || row.revoked_at !== null) {
    return { status: 400, message: 'That bridge is not one of your unassigned bridges.' };
  }
  if (row.gate_phone) {
    if (opts.phone && row.gate_phone === opts.phone) return null;
    return { status: 409, message: 'That bridge is already assigned to another gate.' };
  }
  if (row.owner !== userKey(opts.user)) {
    return { status: 400, message: 'That bridge is not one of your unassigned bridges.' };
  }
  return null;
}

/** Saves last-known typed LoRa radio settings (`DB-4`). */
export async function saveRadioSettings(
  store: Store,
  id: string,
  values: RadioSettingsValues,
  source: RadioSettingsSource,
): Promise<void> {
  await run(
    store,
    `UPDATE bridge_devices
        SET radio_settings = $2::jsonb,
            radio_settings_at = NOW(),
            radio_settings_source = $3
      WHERE id = $1`,
    [id, JSON.stringify(values), source],
  );
}

/** Clears last-known LoRa radio settings (`DB-4`). */
export async function clearRadioSettings(store: Store, id: string): Promise<void> {
  await run(
    store,
    `UPDATE bridge_devices
        SET radio_settings = NULL,
            radio_settings_at = NULL,
            radio_settings_source = NULL
      WHERE id = $1`,
    [id],
  );
}
