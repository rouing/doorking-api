/**
 * @module src/bridge-ota
 *
 * Variant-enforced bridge OTA release validation, artifact storage, single-use `otaToken` registry,
 * `ota_start` payload builder, and in-memory OTA progress tracker (`AC-34..AC-37`, `DB-9`, `DB-10`,
 * `DC-25`, `RC-24`, `SB-31`, `SB-34`).
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { all, one, run, type Store } from './db.ts';
import type { BridgeBoardVariant } from './bridge-devices.ts';

export const BRIDGE_BOARD_VARIANTS = ['p4-eth', 'p4-wifi6'] as const;
export const BRIDGE_OTA_MAX_BYTES = 4_194_304;
export const BRIDGE_OTA_MAX_VERSION_LEN = 32;
export const BRIDGE_OTA_RELEASE_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
export const BRIDGE_OTA_SHA256_RE = /^[0-9a-f]{64}$/;
export const BRIDGE_OTA_DEFAULT_TOKEN_TTL_MS = 600_000;
const OTA_TOKEN_RE = /^[0-9a-f]{64}$/;

export interface BridgeOtaPqSig {
  alg: string;
  keyId: string;
  sigB64: string;
  [key: string]: unknown;
}

export interface BridgeOtaRelease {
  id: string;
  boardVariant: BridgeBoardVariant;
  version: string;
  sha256: string;
  sizeBytes: number;
  pqSig: BridgeOtaPqSig | null;
  filePath: string;
  notes: string | null;
  uploadedBy: string | null;
  createdAt: string;
}

export interface CreateOtaReleaseInput {
  id?: string;
  boardVariant: unknown;
  version: unknown;
  binary: Buffer | Uint8Array;
  sha256?: string | null;
  pqSig?: unknown;
  notes?: string | null;
  uploadedBy?: string | null;
  mediaDir: string;
}

export interface OtaStartPayload {
  releaseId: string;
  version: string;
  boardVariant: BridgeBoardVariant;
  sha256: string;
  size: number;
  otaToken: string;
  pqSig?: BridgeOtaPqSig;
}

export type BridgeOtaStatusState =
  | 'idle'
  | 'starting'
  | 'downloading'
  | 'verifying'
  | 'rebooting'
  | 'succeeded'
  | 'failed'
  | 'aborted';

export interface BridgeOtaStatus {
  deviceId: string;
  state: BridgeOtaStatusState;
  releaseId: string | null;
  version: string | null;
  boardVariant: BridgeBoardVariant | null;
  bytes: number;
  total: number;
  percent: number;
  error: string | null;
  restarting: boolean;
  updatedAt: string;
}

export interface OtaProgressFrame {
  releaseId: string;
  bytesWritten: number;
  totalBytes: number;
  percent?: number;
}

export interface OtaResultFrame {
  releaseId: string;
  ok: boolean;
  error?: string;
  restarting?: boolean;
}

export interface ConsumedOtaToken {
  deviceId: string;
  releaseId: string;
}

/** 400 validation error for OTA release uploads, queries, or metadata (`AC-35`, `DB-9`, `DB-10`). */
export class BridgeOtaValidationError extends Error {
  readonly status = 400;
  readonly code: string;
  readonly field?: string;

  constructor(message: string, code = 'bridge_ota_invalid', field?: string) {
    super(message);
    this.name = 'BridgeOtaValidationError';
    this.code = code;
    if (field !== undefined) this.field = field;
  }
}

/** 409 error thrown whenever a bridge's board variant is missing or differs from the release (`SB-34`). */
export class BridgeOtaVariantMismatchError extends Error {
  readonly status = 409;
  readonly code = 'bridge_ota_variant_mismatch';
  readonly deviceVariant: string | null;
  readonly releaseVariant: BridgeBoardVariant;

  constructor(deviceVariant: string | null, releaseVariant: BridgeBoardVariant) {
    const message = deviceVariant
      ? `This firmware release is for ${releaseVariant}, not this bridge (${deviceVariant}).`
      : `This firmware release is for ${releaseVariant}, but this bridge's board variant is unknown.`;
    super(message);
    this.name = 'BridgeOtaVariantMismatchError';
    this.deviceVariant = deviceVariant;
    this.releaseVariant = releaseVariant;
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** Validates that `boardVariant` is strictly `'p4-eth'` or `'p4-wifi6'` (`DB-10`). */
export function parseBoardVariant(value: unknown): BridgeBoardVariant {
  if (value !== 'p4-eth' && value !== 'p4-wifi6') {
    throw new BridgeOtaValidationError(
      "boardVariant must be 'p4-eth' or 'p4-wifi6'.",
      'bridge_ota_invalid_variant',
      'boardVariant',
    );
  }
  return value;
}

/** Validates `version` as a non-empty printable ASCII string of at most 32 characters. */
export function validateOtaVersion(value: unknown): string {
  if (typeof value !== 'string') {
    throw new BridgeOtaValidationError('version must be a non-empty string.', 'bridge_ota_invalid_version', 'version');
  }
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > BRIDGE_OTA_MAX_VERSION_LEN || /[\x00-\x1f\x7f]/.test(trimmed)) {
    throw new BridgeOtaValidationError(
      `version must be 1 to ${BRIDGE_OTA_MAX_VERSION_LEN} printable ASCII characters.`,
      'bridge_ota_invalid_version',
      'version',
    );
  }
  return trimmed;
}

/** Validates `releaseId` against `^[A-Za-z0-9_-]{1,64}$` (`DC-25`, `SB-31`). */
export function validateReleaseId(value: unknown): string {
  if (typeof value !== 'string' || !BRIDGE_OTA_RELEASE_ID_RE.test(value)) {
    throw new BridgeOtaValidationError(
      'releaseId must be 1 to 64 characters matching [A-Za-z0-9_-].',
      'bridge_ota_invalid_release_id',
      'releaseId',
    );
  }
  return value;
}

/** Validates binary size (`1..4_194_304` bytes), computes SHA-256, and verifies optional caller SHA-256. */
export function validateOtaBinary(
  binary: Buffer | Uint8Array,
  expectedSha256?: string | null,
): { buffer: Buffer; sha256: string; sizeBytes: number } {
  if (!(binary instanceof Uint8Array)) {
    throw new BridgeOtaValidationError('Firmware binary must be a Buffer or Uint8Array.', 'bridge_ota_invalid_binary', 'file');
  }
  const buffer = Buffer.isBuffer(binary) ? binary : Buffer.from(binary);
  if (buffer.length < 1 || buffer.length > BRIDGE_OTA_MAX_BYTES) {
    throw new BridgeOtaValidationError(
      `Firmware binary size must be between 1 and ${BRIDGE_OTA_MAX_BYTES} bytes (4 MiB).`,
      'bridge_ota_invalid_size',
      'file',
    );
  }
  const sha256 = crypto.createHash('sha256').update(buffer).digest('hex');
  if (expectedSha256 !== undefined && expectedSha256 !== null && expectedSha256 !== '') {
    if (typeof expectedSha256 !== 'string') {
      throw new BridgeOtaValidationError('sha256 must be a 64-character hex string.', 'bridge_ota_invalid_sha256', 'sha256');
    }
    const normalized = expectedSha256.trim().toLowerCase();
    if (!BRIDGE_OTA_SHA256_RE.test(normalized)) {
      throw new BridgeOtaValidationError('sha256 must be a 64-character hex string.', 'bridge_ota_invalid_sha256', 'sha256');
    }
    if (normalized !== sha256) {
      throw new BridgeOtaValidationError(
        `Uploaded firmware SHA-256 (${sha256}) does not match expected (${normalized}).`,
        'bridge_ota_sha256_mismatch',
        'sha256',
      );
    }
  }
  return { buffer, sha256, sizeBytes: buffer.length };
}

const PQ_SIG_ASCII_RE = /^[\x20-\x7e]{1,64}$/;
const PQ_SIG_B64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

/** Validates optional `pqSig` JSON object (`{alg, keyId, sigB64}`). */
export function validatePqSig(value: unknown): BridgeOtaPqSig | null {
  if (value === undefined || value === null) return null;
  if (!isPlainObject(value)) {
    throw new BridgeOtaValidationError('pqSig must be a JSON object.', 'bridge_ota_invalid_pq_sig', 'pqSig');
  }
  const alg = typeof value.alg === 'string' ? value.alg.trim() : '';
  if (!PQ_SIG_ASCII_RE.test(alg)) {
    throw new BridgeOtaValidationError('pqSig.alg must be 1 to 64 printable ASCII characters.', 'bridge_ota_invalid_pq_sig', 'pqSig');
  }
  const keyId = typeof value.keyId === 'string' ? value.keyId.trim() : '';
  if (!PQ_SIG_ASCII_RE.test(keyId)) {
    throw new BridgeOtaValidationError('pqSig.keyId must be 1 to 64 printable ASCII characters.', 'bridge_ota_invalid_pq_sig', 'pqSig');
  }
  const sigB64 = typeof value.sigB64 === 'string' ? value.sigB64.trim() : '';
  if (sigB64.length < 4 || sigB64.length % 4 !== 0 || !PQ_SIG_B64_RE.test(sigB64)) {
    throw new BridgeOtaValidationError('pqSig.sigB64 must be a valid base64 string.', 'bridge_ota_invalid_pq_sig', 'pqSig');
  }
  return { ...value, alg, keyId, sigB64 };
}

/** Resolves `<mediaDir>/bridge-ota/<releaseId>.bin` safely, preventing any path traversal. */
export function otaArtifactPathFor(mediaDir: string, releaseId: string): string {
  const safeId = validateReleaseId(releaseId);
  const otaDir = path.resolve(mediaDir, 'bridge-ota');
  const resolved = path.resolve(otaDir, `${safeId}.bin`);
  if (!resolved.startsWith(otaDir + path.sep)) {
    throw new BridgeOtaValidationError('Invalid OTA artifact path.', 'bridge_ota_invalid_release_id', 'releaseId');
  }
  return resolved;
}

async function writeOtaArtifactAtomic(mediaDir: string, releaseId: string, data: Buffer): Promise<string> {
  const targetPath = otaArtifactPathFor(mediaDir, releaseId);
  const otaDir = path.dirname(targetPath);
  await fs.promises.mkdir(otaDir, { recursive: true, mode: 0o755 });
  const tmpPath = path.join(otaDir, `.${releaseId}.${crypto.randomBytes(8).toString('hex')}.tmp`);
  try {
    await fs.promises.writeFile(tmpPath, data, { mode: 0o644 });
    await fs.promises.rename(tmpPath, targetPath);
    return targetPath;
  } catch (err) {
    await fs.promises.unlink(tmpPath).catch(() => {});
    throw err;
  }
}

interface BridgeOtaReleaseRow {
  id: string;
  board_variant: BridgeBoardVariant;
  version: string;
  sha256: string;
  size_bytes: number;
  pq_sig: BridgeOtaPqSig | null;
  file_path: string;
  notes: string | null;
  uploaded_by: string | null;
  created_at: string;
}

const SELECT_RELEASE_COLS = `id, board_variant, version, sha256, size_bytes, pq_sig, file_path, notes, uploaded_by, created_at`;

function rowToRelease(row: BridgeOtaReleaseRow): BridgeOtaRelease {
  return {
    id: row.id,
    boardVariant: row.board_variant,
    version: row.version,
    sha256: row.sha256,
    sizeBytes: Number(row.size_bytes),
    pqSig: row.pq_sig ?? null,
    filePath: row.file_path,
    notes: row.notes ?? null,
    uploadedBy: row.uploaded_by ?? null,
    createdAt: row.created_at,
  };
}

/** Validates, stores the `.bin` artifact atomically, and inserts a `bridge_ota_releases` row (`DB-9`, `DB-10`, `AC-35`). */
export async function createOtaRelease(store: Store, input: CreateOtaReleaseInput): Promise<BridgeOtaRelease> {
  const id = input.id !== undefined ? validateReleaseId(input.id) : `ota_${crypto.randomBytes(12).toString('hex')}`;
  const boardVariant = parseBoardVariant(input.boardVariant);
  const version = validateOtaVersion(input.version);
  const { buffer, sha256, sizeBytes } = validateOtaBinary(input.binary, input.sha256);
  const pqSig = validatePqSig(input.pqSig);
  const notes = typeof input.notes === 'string' && input.notes.trim().length > 0 ? input.notes.trim() : null;
  const uploadedBy = typeof input.uploadedBy === 'string' && input.uploadedBy.trim().length > 0
    ? input.uploadedBy.trim()
    : null;

  const filePath = await writeOtaArtifactAtomic(input.mediaDir, id, buffer);
  try {
    const row = await one<BridgeOtaReleaseRow>(
      store,
      `INSERT INTO bridge_ota_releases
         (id, board_variant, version, sha256, size_bytes, pq_sig, file_path, notes, uploaded_by)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9)
       RETURNING ${SELECT_RELEASE_COLS}`,
      [id, boardVariant, version, sha256, sizeBytes, pqSig ? JSON.stringify(pqSig) : null, filePath, notes, uploadedBy],
    );
    if (!row) throw new Error('Failed to insert bridge_ota_releases row');
    return rowToRelease(row);
  } catch (err) {
    await fs.promises.unlink(filePath).catch(() => {});
    throw err;
  }
}

/** Lists OTA releases newest-first, optionally filtered by `boardVariant` (`DB-10`, `AC-35`). */
export async function listOtaReleases(
  store: Store,
  opts: { boardVariant?: unknown } = {},
): Promise<BridgeOtaRelease[]> {
  if (opts.boardVariant !== undefined && opts.boardVariant !== null && opts.boardVariant !== '') {
    const variant = parseBoardVariant(opts.boardVariant);
    const rows = await all<BridgeOtaReleaseRow>(
      store,
      `SELECT ${SELECT_RELEASE_COLS}
       FROM bridge_ota_releases
       WHERE board_variant = $1
       ORDER BY created_at DESC, id DESC`,
      [variant],
    );
    return rows.map(rowToRelease);
  }
  const rows = await all<BridgeOtaReleaseRow>(
    store,
    `SELECT ${SELECT_RELEASE_COLS}
     FROM bridge_ota_releases
     ORDER BY created_at DESC, id DESC`,
  );
  return rows.map(rowToRelease);
}

/** Fetches a single OTA release by ID, returning `null` if missing or invalidly formatted. */
export async function getOtaRelease(store: Store, releaseId: string): Promise<BridgeOtaRelease | null> {
  if (typeof releaseId !== 'string' || !BRIDGE_OTA_RELEASE_ID_RE.test(releaseId)) return null;
  const row = await one<BridgeOtaReleaseRow>(
    store,
    `SELECT ${SELECT_RELEASE_COLS} FROM bridge_ota_releases WHERE id = $1`,
    [releaseId],
  );
  return row ? rowToRelease(row) : null;
}

/** Deletes an OTA release row and removes its artifact file if present. */
export async function deleteOtaRelease(store: Store, releaseId: string): Promise<boolean> {
  const existing = await getOtaRelease(store, releaseId);
  if (!existing) return false;
  const deleted = await run(store, `DELETE FROM bridge_ota_releases WHERE id = $1`, [existing.id]);
  if (deleted > 0) {
    await fs.promises.unlink(existing.filePath).catch(() => {});
    return true;
  }
  return false;
}

/**
 * Enforces `SB-34`: throws `BridgeOtaVariantMismatchError` (409 `bridge_ota_variant_mismatch`)
 * whenever `deviceVariant` is null/undefined or differs from `releaseVariant`.
 */
export function assertOtaVariantMatch(
  deviceVariant: BridgeBoardVariant | string | null | undefined,
  releaseVariant: BridgeBoardVariant,
): void {
  if (!deviceVariant || deviceVariant !== releaseVariant) {
    throw new BridgeOtaVariantMismatchError(deviceVariant ?? null, releaseVariant);
  }
}

interface OtaTokenEntry {
  deviceId: string;
  releaseId: string;
  expiresAt: number;
}

/**
 * Single-use, short-lived `otaToken` registry scoped to `(deviceId, releaseId)` (`SB-31`).
 */
export class BridgeOtaTokenRegistry {
  private readonly tokens = new Map<string, OtaTokenEntry>();
  private readonly now: () => number;

  constructor(now: () => number = () => Date.now()) {
    this.now = now;
  }

  private purgeExpired(nowMs: number): void {
    for (const [token, entry] of this.tokens) {
      if (nowMs >= entry.expiresAt) this.tokens.delete(token);
    }
  }

  issue(deviceId: string, releaseId: string, ttlMs = BRIDGE_OTA_DEFAULT_TOKEN_TTL_MS): string {
    if (!deviceId || typeof deviceId !== 'string') {
      throw new BridgeOtaValidationError('deviceId must be a non-empty string.', 'bridge_ota_invalid_device', 'deviceId');
    }
    validateReleaseId(releaseId);
    if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
      throw new BridgeOtaValidationError('ttlMs must be a positive number.', 'bridge_ota_invalid_ttl', 'ttlMs');
    }
    const nowMs = this.now();
    this.purgeExpired(nowMs);
    const token = crypto.randomBytes(32).toString('hex');
    this.tokens.set(token, {
      deviceId,
      releaseId,
      expiresAt: nowMs + ttlMs,
    });
    return token;
  }

  consume(token: string, releaseId: string): ConsumedOtaToken | null {
    if (typeof token !== 'string' || !OTA_TOKEN_RE.test(token)) return null;
    const entry = this.tokens.get(token);
    if (!entry) return null;
    const nowMs = this.now();
    if (nowMs >= entry.expiresAt) {
      this.tokens.delete(token);
      return null;
    }
    if (entry.releaseId !== releaseId) return null;
    this.tokens.delete(token);
    return { deviceId: entry.deviceId, releaseId: entry.releaseId };
  }

  revokeForDevice(deviceId: string): number {
    let removed = 0;
    for (const [token, entry] of this.tokens) {
      if (entry.deviceId === deviceId) {
        this.tokens.delete(token);
        removed++;
      }
    }
    return removed;
  }

  clear(): void {
    this.tokens.clear();
  }

  get size(): number {
    this.purgeExpired(this.now());
    return this.tokens.size;
  }
}

const defaultTokenRegistry = new BridgeOtaTokenRegistry();

/** Issues a 32-byte random hex `otaToken` scoped to `(deviceId, releaseId)` (`SB-31`). */
export function issueOtaToken(
  deviceId: string,
  releaseId: string,
  ttlMs = BRIDGE_OTA_DEFAULT_TOKEN_TTL_MS,
): string {
  return defaultTokenRegistry.issue(deviceId, releaseId, ttlMs);
}

/** Verifies `token` is unexpired and matches `releaseId`, then immediately deletes it (single-use) (`SB-31`). */
export function consumeOtaToken(token: string, releaseId: string): ConsumedOtaToken | null {
  return defaultTokenRegistry.consume(token, releaseId);
}

/** Revokes all outstanding `otaToken` entries for `deviceId` (on disconnect/abort/revoke) (`SB-31`). */
export function revokeOtaTokensForDevice(deviceId: string): number {
  return defaultTokenRegistry.revokeForDevice(deviceId);
}

/**
 * Builds the `ota_start` admin command payload (`RC-24`, Round 4 `C-1`/`G-3`):
 * exact keys `{ releaseId, version, boardVariant, sha256, size, otaToken }` plus `pqSig`
 * ONLY when `release.pqSig != null`.
 */
export function buildOtaStartPayload(
  release: Pick<BridgeOtaRelease, 'id' | 'version' | 'boardVariant' | 'sha256' | 'sizeBytes' | 'pqSig'>,
  otaToken: string,
): OtaStartPayload {
  const payload: OtaStartPayload = {
    releaseId: release.id,
    version: release.version,
    boardVariant: release.boardVariant,
    sha256: release.sha256,
    size: release.sizeBytes,
    otaToken,
  };
  if (release.pqSig != null) {
    payload.pqSig = release.pqSig;
  }
  return payload;
}

/**
 * In-memory per-device OTA progress tracker updated from `ota_progress` and `ota_result` frames (`DC-25`).
 */
export class BridgeOtaTracker {
  private readonly statuses = new Map<string, BridgeOtaStatus>();
  private readonly now: () => Date;

  constructor(now: () => Date = () => new Date()) {
    this.now = now;
  }

  get(deviceId: string): BridgeOtaStatus | null {
    const entry = this.statuses.get(deviceId);
    return entry ? { ...entry } : null;
  }

  markStarting(
    deviceId: string,
    release: Pick<BridgeOtaRelease, 'id' | 'version' | 'boardVariant' | 'sizeBytes'>,
  ): BridgeOtaStatus {
    const status: BridgeOtaStatus = {
      deviceId,
      state: 'starting',
      releaseId: release.id,
      version: release.version,
      boardVariant: release.boardVariant,
      bytes: 0,
      total: release.sizeBytes,
      percent: 0,
      error: null,
      restarting: false,
      updatedAt: this.now().toISOString(),
    };
    this.statuses.set(deviceId, status);
    return { ...status };
  }

  handleProgress(deviceId: string, frame: OtaProgressFrame): BridgeOtaStatus {
    const prev = this.statuses.get(deviceId);
    const sameRelease = prev && prev.releaseId === frame.releaseId;
    const total = Math.max(0, frame.totalBytes);
    const bytes = Math.max(0, frame.bytesWritten);
    const rawPercent = frame.percent !== undefined
      ? frame.percent
      : (total > 0 ? Math.min(100, Math.round((bytes / total) * 100)) : 0);
    const percent = Math.max(0, Math.min(100, rawPercent));
    const state: BridgeOtaStatusState =
      percent >= 100 || (total > 0 && bytes >= total) ? 'verifying' : 'downloading';

    const status: BridgeOtaStatus = {
      deviceId,
      state,
      releaseId: frame.releaseId,
      version: sameRelease ? prev.version : null,
      boardVariant: sameRelease ? prev.boardVariant : null,
      bytes,
      total,
      percent,
      error: null,
      restarting: false,
      updatedAt: this.now().toISOString(),
    };
    this.statuses.set(deviceId, status);
    return { ...status };
  }

  handleResult(deviceId: string, frame: OtaResultFrame): BridgeOtaStatus {
    const prev = this.statuses.get(deviceId);
    const sameRelease = prev && prev.releaseId === frame.releaseId;
    let state: BridgeOtaStatusState;
    let error: string | null = null;
    let restarting = false;

    if (frame.ok) {
      restarting = Boolean(frame.restarting);
      state = restarting ? 'rebooting' : 'succeeded';
    } else {
      error = frame.error && frame.error.length > 0 ? frame.error : 'ota_failed';
      state = error === 'ota_aborted' ? 'aborted' : 'failed';
    }

    const total = sameRelease ? prev.total : 0;
    const bytes = frame.ok ? (total > 0 ? total : (sameRelease ? prev.bytes : 0)) : (sameRelease ? prev.bytes : 0);
    const percent = frame.ok ? 100 : (sameRelease ? prev.percent : 0);

    const status: BridgeOtaStatus = {
      deviceId,
      state,
      releaseId: frame.releaseId,
      version: sameRelease ? prev.version : null,
      boardVariant: sameRelease ? prev.boardVariant : null,
      bytes,
      total,
      percent,
      error,
      restarting,
      updatedAt: this.now().toISOString(),
    };
    this.statuses.set(deviceId, status);
    return { ...status };
  }

  markAborted(deviceId: string, releaseId?: string | null): BridgeOtaStatus {
    const prev = this.statuses.get(deviceId);
    const targetReleaseId = releaseId ?? prev?.releaseId ?? null;
    const sameRelease = prev && prev.releaseId === targetReleaseId;
    const status: BridgeOtaStatus = {
      deviceId,
      state: 'aborted',
      releaseId: targetReleaseId,
      version: sameRelease ? prev.version : null,
      boardVariant: sameRelease ? prev.boardVariant : null,
      bytes: sameRelease ? prev.bytes : 0,
      total: sameRelease ? prev.total : 0,
      percent: sameRelease ? prev.percent : 0,
      error: 'ota_aborted',
      restarting: false,
      updatedAt: this.now().toISOString(),
    };
    this.statuses.set(deviceId, status);
    return { ...status };
  }

  markRebooted(deviceId: string): BridgeOtaStatus | null {
    const prev = this.statuses.get(deviceId);
    if (!prev || prev.state !== 'rebooting') return prev ? { ...prev } : null;
    const status: BridgeOtaStatus = {
      ...prev,
      state: 'succeeded',
      restarting: false,
      updatedAt: this.now().toISOString(),
    };
    this.statuses.set(deviceId, status);
    return { ...status };
  }

  reset(deviceId: string): void {
    this.statuses.delete(deviceId);
  }

  clear(): void {
    this.statuses.clear();
  }
}
