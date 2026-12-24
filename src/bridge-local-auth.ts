/**
 * @module src/bridge-local-auth
 *
 * Bridge local authentication & security audit primitives (`DB-6`..`DB-8`, `AC-31`..`AC-33`, `AC-38`,
 * `SB-26`..`SB-30`, `INV-31`):
 * - Pure Node `crypto` + `BigInt` SRP6a (`ESP_NG_3072`, `g = 5`, SHA-512) matching ESP-IDF `esp_srp`.
 * - Encrypted break-glass local user credential lifecycle (`ensureBreakGlassUser`, `rerollBreakGlassUser`,
 *   `revealBreakGlassUser`).
 * - Short-lived single-use local auth grant generator (`generateLocalAuthGrant`, 300 s TTL).
 * - Bridge security audit log (`writeBridgeAudit`, `listBridgeAudit`).
 * - Console device-code approval flow (`createConsoleAuth`, `getConsoleAuth`, `approveConsoleAuth`,
 *   `denyConsoleAuth`).
 */
import crypto from 'node:crypto';
import { all, decrypt, encrypt, one, phoneDigits, run, transaction, type Store } from './db.ts';
import { httpError } from './errors.ts';
import { userKey } from './users.ts';

export const SRP_SALT_BYTES = 16;
export const SRP_VERIFIER_BYTES = 384;
export const SRP_G = 5n;

/**
 * RFC 5054 Appendix A 3072-bit safe prime `N` (`ESP_NG_3072`), matching
 * `DKS-RS232-USB-BRIDGE/components/dks_core/src/sec2_session.c` (`k_srp_n3072`).
 */
export const SRP_N_3072_HEX =
  'ffffffffffffffffc90fdaa22168c234c4c6628b80dc1cd1' +
  '29024e088a67cc74020bbea63b139b22514a08798e3404dd' +
  'ef9519b3cd3a431b302b0a6df25f14374fe1356d6d51c245' +
  'e485b576625e7ec6f44c42e9a637ed6b0bff5cb6f406b7ed' +
  'ee386bfb5a899fa5ae9f24117c4b1fe649286651ece45b3d' +
  'c2007cb8a163bf0598da48361c55d39a69163fa8fd24cf5f' +
  '83655d23dca3ad961c62f356208552bb9ed529077096966d' +
  '670c354e4abc9804f1746c08ca18217c32905e462e36ce3b' +
  'e39e772c180e86039b2783a2ec07a28fb5c55df06f4c52c9' +
  'de2bcbf6955817183995497cea956ae515d2261898fa0510' +
  '15728e5a8aaac42dad33170d04507a33a85521abdf1cba64' +
  'ecfb850458dbef0a8aea71575d060c7db3970f85a6e1e4c7' +
  'abf5ae8cdb0933d71e8c94e04a25619dcee3d2261ad2ee6b' +
  'f12ffa06d98a0864d87602733ec86a64521f2b18177b200c' +
  'bbe117577a615d6c770988c0bad946e208e24fa074e5ab31' +
  '43db5bfce0fd108e4b82d120a93ad2caffffffffffffffff';

export const SRP_N_3072 = BigInt(`0x${SRP_N_3072_HEX}`);

const BREAK_GLASS_USERNAME = 'breakglass';
const BREAK_GLASS_PASSWORD_LEN = 16;
const PASSWORD_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
const CROCKFORD_B32 = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const CONSOLE_CODE_RE = /^[0-9A-HJKMNP-TV-Z]{8}$/;

export interface SrpCredential {
  username: string;
  password: string;
  salt: Buffer;
  verifier: Buffer;
  saltHex: string;
  verifierHex: string;
  saltB64: string;
  verifierB64: string;
}

export interface BreakGlassUserRecord {
  deviceId: string;
  username: string;
  password: string;
  saltHex: string;
  verifierHex: string;
  saltB64: string;
  verifierB64: string;
  generation: number;
  revealedAt: string | null;
  pendingReroll: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface LocalAuthGrant {
  grantId: string;
  username: string;
  password: string;
  salt: Buffer;
  verifier: Buffer;
  saltHex: string;
  verifierHex: string;
  saltB64: string;
  verifierB64: string;
  ttlS: number;
  expiresAt: string;
}

export interface BridgeAuditEntryInput {
  deviceId: string;
  gatePhone?: string | null;
  actor?: string | null;
  action: string;
  detail?: Record<string, unknown> | null;
}

export interface BridgeAuditEvent {
  id: number;
  deviceId: string;
  gatePhone: string | null;
  actor: string | null;
  action: string;
  detail: Record<string, unknown> | null;
  createdAt: string;
}

export type ConsoleAuthStatus = 'pending' | 'approved' | 'denied' | 'expired';

export interface ConsoleAuthRecord {
  code: string;
  deviceId: string;
  status: ConsoleAuthStatus;
  approvedBy: string | null;
  requestId: number | null;
  createdAt: string;
  expiresAt: string;
}

interface BreakGlassRow {
  device_id: string;
  username: string;
  salt_hex: string;
  verifier_hex: string;
  password_enc: string;
  generation: number;
  revealed_at: string | null;
  pending_reroll: boolean;
  created_at: string;
  updated_at: string;
}

interface AuditRow {
  id: number;
  device_id: string;
  gate_phone: string | null;
  actor: string | null;
  action: string;
  detail: Record<string, unknown> | null;
  created_at: string;
}

interface ConsoleAuthRow {
  code: string;
  device_id: string;
  status: ConsoleAuthStatus;
  approved_by: string | null;
  request_id: number | null;
  created_at: string;
  expires_at: string;
}

function randomFromAlphabet(length: number, alphabet: string): string {
  const chars: string[] = [];
  const limit = 256 - (256 % alphabet.length);
  while (chars.length < length) {
    const bytes = crypto.randomBytes(length * 2);
    for (const byte of bytes) {
      if (byte < limit) {
        const ch = alphabet[byte % alphabet.length];
        if (ch !== undefined) chars.push(ch);
        if (chars.length === length) break;
      }
    }
  }
  return chars.join('');
}

function modPow(base: bigint, exp: bigint, mod: bigint): bigint {
  let result = 1n;
  let b = ((base % mod) + mod) % mod;
  let e = exp;
  while (e > 0n) {
    if ((e & 1n) === 1n) result = (result * b) % mod;
    e >>= 1n;
    b = (b * b) % mod;
  }
  return result;
}

/**
 * Computes an ESP-IDF `esp_srp` (`ESP_NG_3072`, `g = 5`, SHA-512) verifier:
 * `x = SHA512(salt || SHA512(username + ":" + password))`, `v = g^x mod N` (384-byte big-endian).
 */
export function computeSrpVerifier(
  username: string,
  password: string,
  salt: Buffer | Uint8Array,
): Buffer {
  if (!username) throw new Error('SRP username must not be empty');
  if (salt.length !== SRP_SALT_BYTES) {
    throw new Error(`SRP salt must be ${SRP_SALT_BYTES} bytes, got ${salt.length}`);
  }
  const inner = crypto.createHash('sha512').update(`${username}:${password}`, 'utf8').digest();
  const xBytes = crypto.createHash('sha512').update(salt).update(inner).digest();
  const x = BigInt(`0x${xBytes.toString('hex')}`);
  const v = modPow(SRP_G, x, SRP_N_3072);
  return Buffer.from(v.toString(16).padStart(SRP_VERIFIER_BYTES * 2, '0'), 'hex');
}

/** Generates a break-glass credential (`username: 'breakglass'`, 16-char high-entropy password, SRP6a salt+verifier). */
export function generateBreakGlassCredential(): SrpCredential {
  const username = BREAK_GLASS_USERNAME;
  const password = randomFromAlphabet(BREAK_GLASS_PASSWORD_LEN, PASSWORD_ALPHABET);
  const salt = crypto.randomBytes(SRP_SALT_BYTES);
  const verifier = computeSrpVerifier(username, password, salt);
  return {
    username,
    password,
    salt,
    verifier,
    saltHex: salt.toString('hex'),
    verifierHex: verifier.toString('hex'),
    saltB64: salt.toString('base64'),
    verifierB64: verifier.toString('base64'),
  };
}

function toBreakGlassRecord(row: BreakGlassRow, password: string): BreakGlassUserRecord {
  const salt = Buffer.from(row.salt_hex, 'hex');
  const verifier = Buffer.from(row.verifier_hex, 'hex');
  return {
    deviceId: row.device_id,
    username: row.username,
    password,
    saltHex: row.salt_hex,
    verifierHex: row.verifier_hex,
    saltB64: salt.toString('base64'),
    verifierB64: verifier.toString('base64'),
    generation: row.generation,
    revealedAt: row.revealed_at,
    pendingReroll: row.pending_reroll,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** Ensures a `DB-6` break-glass user exists for `deviceId`, creating generation 1 if missing. */
export async function ensureBreakGlassUser(
  store: Store,
  deviceId: string,
): Promise<BreakGlassUserRecord> {
  return transaction(store, async (tx) => {
    const existing = await one<BreakGlassRow>(
      tx,
      'SELECT * FROM bridge_local_users WHERE device_id = $1 FOR UPDATE',
      [deviceId],
    );
    if (existing) {
      return toBreakGlassRecord(existing, decrypt(tx, existing.password_enc));
    }

    const cred = generateBreakGlassCredential();
    const passwordEnc = encrypt(tx, cred.password);
    const inserted = await one<BreakGlassRow>(
      tx,
      `INSERT INTO bridge_local_users
         (device_id, username, salt_hex, verifier_hex, password_enc, generation, revealed_at, pending_reroll, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, 1, NULL, FALSE, NOW(), NOW())
       RETURNING *`,
      [deviceId, cred.username, cred.saltHex, cred.verifierHex, passwordEnc],
    );
    await writeBridgeAudit(tx, {
      deviceId,
      action: 'local_user_rotated',
      detail: { generation: 1, initial: true },
    });
    if (!inserted) throw httpError('Failed to create break-glass credential.', 500);
    return toBreakGlassRecord(inserted, cred.password);
  });
}

/** Rotates (`rerolls`) the `DB-6` break-glass credential for `deviceId`, incrementing `generation` and clearing `pending_reroll`. */
export async function rerollBreakGlassUser(
  store: Store,
  deviceId: string,
): Promise<BreakGlassUserRecord> {
  const cred = generateBreakGlassCredential();
  const passwordEnc = encrypt(store, cred.password);

  return transaction(store, async (tx) => {
    const row = await one<BreakGlassRow>(
      tx,
      `INSERT INTO bridge_local_users
         (device_id, username, salt_hex, verifier_hex, password_enc, generation, revealed_at, pending_reroll, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, 1, NULL, FALSE, NOW(), NOW())
       ON CONFLICT (device_id) DO UPDATE SET
         username = EXCLUDED.username,
         salt_hex = EXCLUDED.salt_hex,
         verifier_hex = EXCLUDED.verifier_hex,
         password_enc = EXCLUDED.password_enc,
         generation = bridge_local_users.generation + 1,
         revealed_at = NULL,
         pending_reroll = FALSE,
         updated_at = NOW()
       RETURNING *`,
      [deviceId, cred.username, cred.saltHex, cred.verifierHex, passwordEnc],
    );
    if (!row) throw httpError('Failed to rotate break-glass credential.', 500);
    await writeBridgeAudit(tx, {
      deviceId,
      action: 'local_user_rotated',
      detail: { generation: row.generation },
    });
    return toBreakGlassRecord(row, cred.password);
  });
}

/**
 * Reveals the `DB-6` break-glass credential for offline use (`AC-32`, `SB-28`):
 * marks `revealed_at` + `pending_reroll = true` and writes a `local_user_revealed` `DB-7` audit entry.
 */
export async function revealBreakGlassUser(
  store: Store,
  deviceId: string,
  actor: string,
  gatePhone: string | null = null,
): Promise<BreakGlassUserRecord> {
  const cleanActor = userKey(actor);
  const cleanPhone = gatePhone ? phoneDigits(gatePhone) : null;

  return transaction(store, async (tx) => {
    const row = await one<BreakGlassRow>(
      tx,
      `UPDATE bridge_local_users
          SET revealed_at = NOW(),
              pending_reroll = TRUE,
              updated_at = NOW()
        WHERE device_id = $1
        RETURNING *`,
      [deviceId],
    );
    if (!row) {
      throw httpError('No break-glass credential exists for this bridge.', 404);
    }
    const password = decrypt(tx, row.password_enc);
    await writeBridgeAudit(tx, {
      deviceId,
      gatePhone: cleanPhone,
      actor: cleanActor,
      action: 'local_user_revealed',
      detail: { generation: row.generation },
    });
    return toBreakGlassRecord(row, password);
  });
}

/** Generates a short-lived single-use SRP6a session grant (`AC-31`, `SB-29`, 30..600 s TTL, default 300 s). */
export function generateLocalAuthGrant(actor: string, ttlS = 300): LocalAuthGrant {
  const clampedTtl = Math.max(30, Math.min(600, Math.floor(Number(ttlS) || 300)));
  const username = String(actor ?? '').trim() || 'admin';
  const password = randomFromAlphabet(BREAK_GLASS_PASSWORD_LEN, PASSWORD_ALPHABET);
  const salt = crypto.randomBytes(SRP_SALT_BYTES);
  const verifier = computeSrpVerifier(username, password, salt);
  return {
    grantId: crypto.randomBytes(12).toString('hex'),
    username,
    password,
    salt,
    verifier,
    saltHex: salt.toString('hex'),
    verifierHex: verifier.toString('hex'),
    saltB64: salt.toString('base64'),
    verifierB64: verifier.toString('base64'),
    ttlS: clampedTtl,
    expiresAt: new Date(Date.now() + clampedTtl * 1000).toISOString(),
  };
}

function toAuditEvent(row: AuditRow): BridgeAuditEvent {
  return {
    id: row.id,
    deviceId: row.device_id,
    gatePhone: row.gate_phone,
    actor: row.actor,
    action: row.action,
    detail: row.detail,
    createdAt: row.created_at,
  };
}

/** Writes a `DB-7` bridge security audit event (`bridge_audit_log`). */
export async function writeBridgeAudit(
  store: Store,
  entry: BridgeAuditEntryInput,
): Promise<BridgeAuditEvent> {
  const gatePhone = entry.gatePhone ? phoneDigits(entry.gatePhone) : null;
  const actor = entry.actor ? String(entry.actor).trim() || null : null;
  const detail = entry.detail ?? null;
  const row = await one<AuditRow>(
    store,
    `INSERT INTO bridge_audit_log (device_id, gate_phone, actor, action, detail)
     VALUES ($1, $2, $3, $4, $5::jsonb)
     RETURNING *`,
    [entry.deviceId, gatePhone, actor, entry.action, detail ? JSON.stringify(detail) : null],
  );
  if (!row) throw httpError('Failed to write bridge audit event.', 500);
  return toAuditEvent(row);
}

/** Lists `DB-7` bridge security audit events for `deviceId`, newest first. */
export async function listBridgeAudit(
  store: Store,
  deviceId: string,
  limit = 50,
  beforeId?: number,
): Promise<BridgeAuditEvent[]> {
  const clampedLimit = Math.max(1, Math.min(200, Math.floor(Number(limit) || 50)));
  const rows =
    beforeId && Number.isFinite(beforeId)
      ? await all<AuditRow>(
          store,
          `SELECT * FROM bridge_audit_log
          WHERE device_id = $1 AND id < $2
          ORDER BY created_at DESC, id DESC
          LIMIT $3`,
          [deviceId, Math.floor(beforeId), clampedLimit],
        )
      : await all<AuditRow>(
          store,
          `SELECT * FROM bridge_audit_log
          WHERE device_id = $1
          ORDER BY created_at DESC, id DESC
          LIMIT $2`,
          [deviceId, clampedLimit],
        );
  return rows.map(toAuditEvent);
}

/** Normalizes an 8-character Crockford Base32 console sign-in code (stripping hyphens/whitespace). */
export function normalizeConsoleCode(input: string): string | null {
  const clean = String(input ?? '')
    .trim()
    .replace(/[-\s]/g, '')
    .toUpperCase();
  return CONSOLE_CODE_RE.test(clean) ? clean : null;
}

/** Generates a random 8-character Crockford Base32 console sign-in code. */
export function generateConsoleCode(): string {
  return randomFromAlphabet(8, CROCKFORD_B32);
}

function toConsoleAuthRecord(row: ConsoleAuthRow): ConsoleAuthRecord {
  return {
    code: row.code,
    deviceId: row.device_id,
    status: row.status,
    approvedBy: row.approved_by,
    requestId: row.request_id ?? null,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
  };
}

/** Creates a `DB-8` console sign-in approval code (8-char Crockford Base32, default 300 s TTL). */
export async function createConsoleAuth(
  store: Store,
  deviceId: string,
  ttlS = 300,
  requestId: number | null = null,
): Promise<ConsoleAuthRecord> {
  const clampedTtl = Math.max(1, Math.min(3600, Math.floor(Number(ttlS) || 300)));
  // Expire stale pending challenges for this device so the partial unique index allows a fresh code.
  await run(
    store,
    `UPDATE bridge_console_auth
        SET status = 'expired'
      WHERE device_id = $1 AND status = 'pending' AND expires_at <= NOW()`,
    [deviceId],
  );
  const existing = await one<ConsoleAuthRow>(
    store,
    `SELECT * FROM bridge_console_auth
      WHERE device_id = $1 AND status = 'pending' AND expires_at > NOW()
      LIMIT 1`,
    [deviceId],
  );
  if (existing) return toConsoleAuthRecord(existing);

  for (let attempt = 0; attempt < 5; attempt++) {
    const code = randomFromAlphabet(8, CROCKFORD_B32);
    try {
      const row = await one<ConsoleAuthRow>(
        store,
        `INSERT INTO bridge_console_auth (code, device_id, status, request_id, expires_at)
         VALUES ($1, $2, 'pending', $3, NOW() + ($4 * INTERVAL '1 second'))
         RETURNING *`,
        [code, deviceId, requestId, clampedTtl],
      );
      if (!row) throw httpError('Failed to create console sign-in code.', 500);
      return toConsoleAuthRecord(row);
    } catch (err) {
      if (typeof err === 'object' && err !== null && 'code' in err && err.code === '23505') {
        const active = await one<ConsoleAuthRow>(
          store,
          `SELECT * FROM bridge_console_auth
            WHERE device_id = $1 AND status = 'pending' AND expires_at > NOW()
            LIMIT 1`,
          [deviceId],
        );
        if (active) return toConsoleAuthRecord(active);
        continue;
      }
      throw err;
    }
  }
  throw new Error('Failed to generate unique console auth code');
}

/** Fetches a `DB-8` console sign-in record, transitioning expired pending codes to `'expired'`. */
export async function getConsoleAuth(
  store: Store,
  code: string,
): Promise<ConsoleAuthRecord | null> {
  const clean = normalizeConsoleCode(code);
  if (!clean) return null;
  const row = await one<ConsoleAuthRow>(
    store,
    'SELECT * FROM bridge_console_auth WHERE code = $1',
    [clean],
  );
  if (!row) return null;
  if (row.status === 'pending' && Date.parse(row.expires_at) <= Date.now()) {
    const expired = await one<ConsoleAuthRow>(
      store,
      `UPDATE bridge_console_auth
          SET status = 'expired'
        WHERE code = $1 AND status = 'pending'
        RETURNING *`,
      [clean],
    );
    return toConsoleAuthRecord(expired ?? { ...row, status: 'expired' });
  }
  return toConsoleAuthRecord(row);
}

async function resolveConsoleAuth(
  store: Store,
  code: string,
  actor: string,
  targetStatus: 'approved' | 'denied',
): Promise<ConsoleAuthRecord> {
  const clean = normalizeConsoleCode(code);
  if (!clean) {
    throw httpError('Enter the 8-character console sign-in code (Crockford Base32).', 400);
  }
  const cleanActor = userKey(actor);
  if (!cleanActor) {
    throw httpError('Actor is required.', 400);
  }

  const outcome = await transaction(
    store,
    async (tx): Promise<{ expired: true } | { expired: false; record: ConsoleAuthRecord }> => {
      const existing = await one<ConsoleAuthRow>(
        tx,
        'SELECT * FROM bridge_console_auth WHERE code = $1 FOR UPDATE',
        [clean],
      );
      if (!existing) {
        throw httpError('Console sign-in code not found.', 404);
      }
      if (existing.status === 'pending' && Date.parse(existing.expires_at) <= Date.now()) {
        await run(
          tx,
          `UPDATE bridge_console_auth SET status = 'expired' WHERE code = $1 AND status = 'pending'`,
          [clean],
        );
        return { expired: true };
      }
      if (existing.status !== 'pending') {
        throw httpError(`Console sign-in code is already ${existing.status}.`, 409);
      }

      const updated = await one<ConsoleAuthRow>(
        tx,
        `UPDATE bridge_console_auth
          SET status = $2,
              approved_by = $3
        WHERE code = $1 AND status = 'pending'
        RETURNING *`,
        [clean, targetStatus, cleanActor],
      );
      if (!updated) throw httpError('Failed to update console sign-in code.', 500);
      return { expired: false, record: toConsoleAuthRecord(updated) };
    },
  );
  // Throw after commit so the 'expired' status update persists.
  if (outcome.expired) {
    throw httpError('Console sign-in code has expired.', 410);
  }
  return outcome.record;
}

/** Approves a pending `DB-8` console sign-in request (`AC-33`). */
export function approveConsoleAuth(
  store: Store,
  code: string,
  actor: string,
): Promise<ConsoleAuthRecord> {
  return resolveConsoleAuth(store, code, actor, 'approved');
}

/** Denies a pending `DB-8` console sign-in request (`AC-33`). */
export function denyConsoleAuth(
  store: Store,
  code: string,
  actor: string,
): Promise<ConsoleAuthRecord> {
  return resolveConsoleAuth(store, code, actor, 'denied');
}
