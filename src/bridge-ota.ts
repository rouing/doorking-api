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
import { httpError } from './errors.ts';
import { logger } from './logging.ts';
import { createSafeFetch } from './net-safety.ts';

export const BRIDGE_BOARD_VARIANTS = ['p4-eth', 'p4-wifi6', 'p4-nano'] as const;
export const BRIDGE_OTA_MAX_BYTES = 4_194_304;
export const BRIDGE_OTA_MAX_VERSION_LEN = 32;
export const BRIDGE_OTA_RELEASE_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
export const BRIDGE_OTA_SHA256_RE = /^[0-9a-f]{64}$/;
export const BRIDGE_OTA_DEFAULT_TOKEN_TTL_MS = 600_000;
const OTA_TOKEN_RE = /^[0-9a-f]{64}$/;

export const GITHUB_OTA_REPO = (
  process.env.BRIDGE_OTA_GITHUB_REPO || 'rouing/doorking-lora-bridge'
).trim();
const GITHUB_OTA_CACHE_TTL_MS = 5 * 60 * 1000;
const GITHUB_OTA_API_TIMEOUT_MS = 10_000;
const GITHUB_OTA_DOWNLOAD_TIMEOUT_MS = 15_000;
const GITHUB_OTA_DOWNLOAD_MAX_BYTES = 8 * 1024 * 1024;
const GITHUB_MERGED_DOWNLOAD_MAX_BYTES = 16 * 1024 * 1024;
const GITHUB_OTA_TAG_RE = /^v?[0-9A-Za-z._-]{1,40}$/;
const GITHUB_OTA_REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const DEFAULT_MEDIA_DIR = path.resolve(import.meta.dirname, '..');
const NATIVE_FETCH = globalThis.fetch;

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
  gatePhone: string | null;
  source: 'github' | 'custom';
  quarantinedAt: string | null;
  createdAt: string;
}

export type PublicBridgeOtaRelease = Omit<BridgeOtaRelease, 'filePath'>;

/** Strips server-internal `filePath` before returning an OTA release in any API response. */
export function publicOtaRelease(release: BridgeOtaRelease): PublicBridgeOtaRelease {
  const { filePath: _filePath, ...pub } = release;
  return pub;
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
  gatePhone?: string | null;
  source?: 'github' | 'custom';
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
  gatePhone: string | null;
}

/** 400 validation error for OTA release uploads, queries, or metadata (`AC-35`, `DB-9`, `DB-10`). */
export class BridgeOtaValidationError extends Error {
  readonly status = 400;
  readonly code: string;
  readonly field?: string;

  constructor(message: string, code = 'BRIDGE_OTA_INVALID', field?: string) {
    super(message);
    this.name = 'BridgeOtaValidationError';
    this.code = code;
    if (field !== undefined) this.field = field;
  }
}

/** 409 error thrown whenever a bridge's board variant is missing or differs from the release (`SB-34`). */
export class BridgeOtaVariantMismatchError extends Error {
  readonly status = 409;
  readonly code = 'BRIDGE_OTA_VARIANT_MISMATCH';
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

/** Validates that `boardVariant` is strictly `'p4-eth'`, `'p4-wifi6'`, or `'p4-nano'` (`DB-10`). */
export function parseBoardVariant(value: unknown): BridgeBoardVariant {
  if (value !== 'p4-eth' && value !== 'p4-wifi6' && value !== 'p4-nano') {
    throw new BridgeOtaValidationError(
      "boardVariant must be 'p4-eth', 'p4-wifi6', or 'p4-nano'.",
      'BRIDGE_OTA_INVALID_VARIANT',
      'boardVariant',
    );
  }
  return value;
}

/** Validates `version` as a non-empty printable ASCII string of at most 32 characters. */
export function validateOtaVersion(value: unknown): string {
  if (typeof value !== 'string') {
    throw new BridgeOtaValidationError(
      'version must be a non-empty string.',
      'BRIDGE_OTA_INVALID_VERSION',
      'version',
    );
  }
  const trimmed = value.trim();
  // eslint-disable-next-line no-control-regex -- intentionally rejects ASCII control chars in firmware versions
  const hasControl = /[\x00-\x1f\x7f]/.test(trimmed);
  if (trimmed.length === 0 || trimmed.length > BRIDGE_OTA_MAX_VERSION_LEN || hasControl) {
    throw new BridgeOtaValidationError(
      `version must be 1 to ${BRIDGE_OTA_MAX_VERSION_LEN} printable ASCII characters.`,
      'BRIDGE_OTA_INVALID_VERSION',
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
      'BRIDGE_OTA_INVALID_RELEASE_ID',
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
    throw new BridgeOtaValidationError(
      'Firmware binary must be a Buffer or Uint8Array.',
      'BRIDGE_OTA_INVALID_BINARY',
      'file',
    );
  }
  const buffer = Buffer.isBuffer(binary) ? binary : Buffer.from(binary);
  if (buffer.length < 1 || buffer.length > BRIDGE_OTA_MAX_BYTES) {
    throw new BridgeOtaValidationError(
      `Firmware binary size must be between 1 and ${BRIDGE_OTA_MAX_BYTES} bytes (4 MiB).`,
      'BRIDGE_OTA_INVALID_SIZE',
      'file',
    );
  }
  const sha256 = crypto.createHash('sha256').update(buffer).digest('hex');
  if (expectedSha256 !== undefined && expectedSha256 !== null && expectedSha256 !== '') {
    if (typeof expectedSha256 !== 'string') {
      throw new BridgeOtaValidationError(
        'sha256 must be a 64-character hex string.',
        'BRIDGE_OTA_INVALID_SHA256',
        'sha256',
      );
    }
    const normalized = expectedSha256.trim().toLowerCase();
    if (!BRIDGE_OTA_SHA256_RE.test(normalized)) {
      throw new BridgeOtaValidationError(
        'sha256 must be a 64-character hex string.',
        'BRIDGE_OTA_INVALID_SHA256',
        'sha256',
      );
    }
    if (normalized !== sha256) {
      throw new BridgeOtaValidationError(
        `Uploaded firmware SHA-256 (${sha256}) does not match expected (${normalized}).`,
        'BRIDGE_OTA_SHA256_MISMATCH',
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
    throw new BridgeOtaValidationError(
      'pqSig must be a JSON object.',
      'BRIDGE_OTA_INVALID_PQ_SIG',
      'pqSig',
    );
  }
  const alg = typeof value.alg === 'string' ? value.alg.trim() : '';
  if (!PQ_SIG_ASCII_RE.test(alg)) {
    throw new BridgeOtaValidationError(
      'pqSig.alg must be 1 to 64 printable ASCII characters.',
      'BRIDGE_OTA_INVALID_PQ_SIG',
      'pqSig',
    );
  }
  const keyId = typeof value.keyId === 'string' ? value.keyId.trim() : '';
  if (!PQ_SIG_ASCII_RE.test(keyId)) {
    throw new BridgeOtaValidationError(
      'pqSig.keyId must be 1 to 64 printable ASCII characters.',
      'BRIDGE_OTA_INVALID_PQ_SIG',
      'pqSig',
    );
  }
  const sigB64 = typeof value.sigB64 === 'string' ? value.sigB64.trim() : '';
  if (sigB64.length < 4 || sigB64.length % 4 !== 0 || !PQ_SIG_B64_RE.test(sigB64)) {
    throw new BridgeOtaValidationError(
      'pqSig.sigB64 must be a valid base64 string.',
      'BRIDGE_OTA_INVALID_PQ_SIG',
      'pqSig',
    );
  }
  return { ...value, alg, keyId, sigB64 };
}

/** Resolves `<mediaDir>/bridge-ota/<releaseId>.bin` safely, preventing any path traversal. */
export function otaArtifactPathFor(mediaDir: string, releaseId: string): string {
  const safeId = validateReleaseId(releaseId);
  const otaDir = path.resolve(mediaDir, 'bridge-ota');
  const resolved = path.resolve(otaDir, `${safeId}.bin`);
  if (!resolved.startsWith(otaDir + path.sep)) {
    throw new BridgeOtaValidationError(
      'Invalid OTA artifact path.',
      'BRIDGE_OTA_INVALID_RELEASE_ID',
      'releaseId',
    );
  }
  return resolved;
}

async function writeOtaArtifactNoClobber(
  mediaDir: string,
  releaseId: string,
  data: Buffer,
): Promise<string> {
  const targetPath = otaArtifactPathFor(mediaDir, releaseId);
  const otaDir = path.dirname(targetPath);
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- server-controlled OTA storage directory
  await fs.promises.mkdir(otaDir, { recursive: true, mode: 0o755 });
  const tmpPath = path.join(otaDir, `.${releaseId}.${crypto.randomBytes(8).toString('hex')}.tmp`);
  let linked = false;
  try {
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- server-generated randomBytes temp file with exclusive 'wx' create
    const handle = await fs.promises.open(tmpPath, 'wx', 0o644);
    try {
      await handle.writeFile(data);
    } finally {
      await handle.close();
    }
    // POSIX link() atomically publishes the file without overwriting any existing artifact.
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- validated OTA artifact path inside OTA directory
    await fs.promises.link(tmpPath, targetPath);
    linked = true;
    return targetPath;
  } catch (err) {
    if (linked) {
      // eslint-disable-next-line security/detect-non-literal-fs-filename -- cleanup of newly linked file on error
      await fs.promises.unlink(targetPath).catch(() => {});
    }
    throw err;
  } finally {
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- cleanup of server-generated temp file in OTA directory
    await fs.promises.unlink(tmpPath).catch(() => {});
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
  gate_phone: string | null;
  source: 'github' | 'custom';
  quarantined_at: string | Date | null;
  created_at: string | Date;
}

const SELECT_RELEASE_COLS = `id, board_variant, version, sha256, size_bytes, pq_sig, file_path, notes, uploaded_by, gate_phone, source, quarantined_at, created_at`;

function toIsoNullable(value: string | Date | null | undefined): string | null {
  if (!value) return null;
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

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
    gatePhone: row.gate_phone ?? null,
    source: row.source === 'github' ? 'github' : 'custom',
    quarantinedAt: toIsoNullable(row.quarantined_at),
    createdAt:
      row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
  };
}

/** Validates, stores the `.bin` artifact with no-clobber writes, and inserts a `bridge_ota_releases` row with a server-generated immutable ID. */
export async function createOtaRelease(
  store: Store,
  input: CreateOtaReleaseInput,
): Promise<BridgeOtaRelease> {
  if (input.id !== undefined) {
    throw new BridgeOtaValidationError(
      'Release IDs are server-generated and cannot be supplied by callers.',
      'BRIDGE_OTA_INVALID_RELEASE_ID',
      'id',
    );
  }
  const id = `ota_${crypto.randomBytes(16).toString('hex')}`;
  const boardVariant = parseBoardVariant(input.boardVariant);
  const version = validateOtaVersion(input.version);
  const { buffer, sha256, sizeBytes } = validateOtaBinary(input.binary, input.sha256);
  const pqSig = validatePqSig(input.pqSig);
  const notes =
    typeof input.notes === 'string' && input.notes.trim().length > 0 ? input.notes.trim() : null;
  const uploadedBy =
    typeof input.uploadedBy === 'string' && input.uploadedBy.trim().length > 0
      ? input.uploadedBy.trim()
      : null;
  const gatePhone =
    typeof input.gatePhone === 'string' && input.gatePhone.trim().length > 0
      ? input.gatePhone.replace(/\D/g, '') || null
      : null;
  const source: 'github' | 'custom' = input.source === 'github' ? 'github' : 'custom';

  const filePath = await writeOtaArtifactNoClobber(input.mediaDir, id, buffer);
  let inserted = false;
  try {
    const row = await one<BridgeOtaReleaseRow>(
      store,
      `INSERT INTO bridge_ota_releases
         (id, board_variant, version, sha256, size_bytes, pq_sig, file_path, notes, uploaded_by, gate_phone, source)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9, $10, $11)
       ON CONFLICT DO NOTHING
       RETURNING ${SELECT_RELEASE_COLS}`,
      [
        id,
        boardVariant,
        version,
        sha256,
        sizeBytes,
        pqSig ? JSON.stringify(pqSig) : null,
        filePath,
        notes,
        uploadedBy,
        gatePhone,
        source,
      ],
    );
    if (!row) {
      throw new BridgeOtaValidationError(
        'An identical OTA release already exists.',
        'BRIDGE_OTA_CONFLICT',
      );
    }
    inserted = true;
    return rowToRelease(row);
  } finally {
    if (!inserted) {
      // eslint-disable-next-line security/detect-non-literal-fs-filename -- cleans up newly created artifact after failed/conflicting DB insert
      await fs.promises.unlink(filePath).catch(() => {});
    }
  }
}

export interface ListOtaReleasesOptions {
  boardVariant?: unknown;
  isServerAdmin?: boolean;
  adminGatePhones?: readonly string[];
  gatePhone?: string | null;
}

/**
 * Lists non-quarantined OTA releases newest-first, scoped by caller privilege (`H-05`, `A2-05`).
 * Always returns global (`gate_phone IS NULL`) releases plus custom releases for allowed gates.
 */
export async function listOtaReleases(
  store: Store,
  opts: ListOtaReleasesOptions = {},
): Promise<BridgeOtaRelease[]> {
  const where: string[] = ['quarantined_at IS NULL'];
  const params: unknown[] = [];

  if (opts.boardVariant !== undefined && opts.boardVariant !== null && opts.boardVariant !== '') {
    params.push(parseBoardVariant(opts.boardVariant));
    where.push(`board_variant = $${params.length}`);
  }

  const requestedPhone =
    typeof opts.gatePhone === 'string' ? opts.gatePhone.replace(/\D/g, '') : '';
  const allowedPhones = (opts.adminGatePhones ?? [])
    .map((p) => p.replace(/\D/g, ''))
    .filter(Boolean);

  if (requestedPhone) {
    const canSeeGate = opts.isServerAdmin || allowedPhones.includes(requestedPhone);
    if (canSeeGate) {
      params.push(requestedPhone);
      where.push(`(gate_phone IS NULL OR gate_phone = $${params.length})`);
    } else {
      where.push('gate_phone IS NULL');
    }
  } else if (opts.isServerAdmin) {
    // Server admins see all non-quarantined global and gate-custom releases.
  } else if (allowedPhones.length > 0) {
    params.push(allowedPhones);
    where.push(`(gate_phone IS NULL OR gate_phone = ANY($${params.length}::text[]))`);
  } else {
    where.push('gate_phone IS NULL');
  }

  const rows = await all<BridgeOtaReleaseRow>(
    store,
    `SELECT ${SELECT_RELEASE_COLS}
     FROM bridge_ota_releases
     WHERE ${where.join(' AND ')}
     ORDER BY created_at DESC, id DESC`,
    params,
  );
  return rows.map(rowToRelease);
}

async function listGlobalGithubReleases(store: Store): Promise<BridgeOtaRelease[]> {
  const rows = await all<BridgeOtaReleaseRow>(
    store,
    `SELECT ${SELECT_RELEASE_COLS}
     FROM bridge_ota_releases
     WHERE gate_phone IS NULL AND source = 'github' AND quarantined_at IS NULL
     ORDER BY created_at DESC, id DESC`,
  );
  return rows.map(rowToRelease);
}

export interface GetOtaReleaseOptions {
  gatePhone?: string | null;
  includeQuarantined?: boolean;
}

/**
 * Fetches a single OTA release by ID, enforcing quarantine exclusion and gate scope (`A2-05`).
 * Passing a `gatePhone` string allows global (`gate_phone IS NULL`) or that gate's custom release;
 * omitting it or passing `null` restricts lookup strictly to global releases.
 */
export async function getOtaRelease(
  store: Store,
  releaseId: string,
  opts: GetOtaReleaseOptions = {},
): Promise<BridgeOtaRelease | null> {
  if (typeof releaseId !== 'string' || !BRIDGE_OTA_RELEASE_ID_RE.test(releaseId)) return null;
  const where: string[] = ['id = $1'];
  const params: unknown[] = [releaseId];
  if (!opts.includeQuarantined) {
    where.push('quarantined_at IS NULL');
  }
  const phoneKey = typeof opts.gatePhone === 'string' ? opts.gatePhone.replace(/\D/g, '') : '';
  if (phoneKey) {
    params.push(phoneKey);
    where.push(`(gate_phone IS NULL OR gate_phone = $${params.length})`);
  } else {
    where.push('gate_phone IS NULL');
  }
  const row = await one<BridgeOtaReleaseRow>(
    store,
    `SELECT ${SELECT_RELEASE_COLS} FROM bridge_ota_releases WHERE ${where.join(' AND ')}`,
    params,
  );
  return row ? rowToRelease(row) : null;
}

/**
 * Deletes an OTA release row and its artifact file, enforcing ownership (`A2-10`, `W2A1-19`):
 * when `opts.gatePhone` is set, only custom releases belonging to that gate can be deleted
 * (404 for server admins, 403 `SERVER_ADMIN_REQUIRED` otherwise).
 */
export async function deleteOtaRelease(
  store: Store,
  releaseId: string,
  opts: { gatePhone: string | null; isServerAdmin: boolean },
): Promise<boolean> {
  if (typeof releaseId !== 'string' || !BRIDGE_OTA_RELEASE_ID_RE.test(releaseId)) return false;
  const row = await one<BridgeOtaReleaseRow>(
    store,
    `SELECT ${SELECT_RELEASE_COLS} FROM bridge_ota_releases WHERE id = $1`,
    [releaseId],
  );
  if (!row) return false;
  const isGateScoped = opts.gatePhone !== null;
  const ownerPhone = opts.gatePhone !== null ? opts.gatePhone.replace(/\D/g, '') : '';
  const isOwnedCustom = Boolean(
    ownerPhone && row.gate_phone === ownerPhone && row.source === 'custom',
  );
  if (opts.isServerAdmin) {
    if (isGateScoped && !isOwnedCustom) return false;
  } else if (!isOwnedCustom) {
    throw httpError(
      "Only a server administrator can delete global or other gates' OTA releases.",
      403,
      'SERVER_ADMIN_REQUIRED',
    );
  }
  const deleted = await run(store, `DELETE FROM bridge_ota_releases WHERE id = $1`, [row.id]);
  if (deleted > 0) {
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- deletes verified OTA artifact path stored in DB
    await fs.promises.unlink(row.file_path).catch(() => {});
    return true;
  }
  return false;
}

/**
 * Enforces `SB-34`: throws `BridgeOtaVariantMismatchError` (409 `BRIDGE_OTA_VARIANT_MISMATCH`)
 * whenever `deviceVariant` is null/undefined or differs from `releaseVariant`.
 */
export function assertOtaVariantMatch(
  deviceVariant: string | null | undefined,
  releaseVariant: BridgeBoardVariant,
): void {
  if (!deviceVariant || deviceVariant !== releaseVariant) {
    throw new BridgeOtaVariantMismatchError(deviceVariant ?? null, releaseVariant);
  }
}

interface OtaTokenEntry {
  deviceId: string;
  releaseId: string;
  gatePhone: string | null;
  expiresAt: number;
}

/**
 * Single-use, short-lived `otaToken` registry scoped to `(deviceId, releaseId, gatePhone)` (`SB-31`, `W2A1-18`).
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

  issue(
    deviceId: string,
    releaseId: string,
    gatePhone: string | null = null,
    ttlMs = BRIDGE_OTA_DEFAULT_TOKEN_TTL_MS,
  ): string {
    if (!deviceId || typeof deviceId !== 'string') {
      throw new BridgeOtaValidationError(
        'deviceId must be a non-empty string.',
        'BRIDGE_OTA_INVALID_DEVICE',
        'deviceId',
      );
    }
    validateReleaseId(releaseId);
    if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
      throw new BridgeOtaValidationError(
        'ttlMs must be a positive number.',
        'BRIDGE_OTA_INVALID_TTL',
        'ttlMs',
      );
    }
    const nowMs = this.now();
    this.purgeExpired(nowMs);
    const normalizedPhone =
      typeof gatePhone === 'string' ? gatePhone.replace(/\D/g, '') || null : null;
    const token = crypto.randomBytes(32).toString('hex');
    this.tokens.set(token, {
      deviceId,
      releaseId,
      gatePhone: normalizedPhone,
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
    return {
      deviceId: entry.deviceId,
      releaseId: entry.releaseId,
      gatePhone: entry.gatePhone,
    };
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

/** Issues a 32-byte random hex `otaToken` scoped to `(deviceId, releaseId, gatePhone)` (`SB-31`, `W2A1-18`). */
export function issueOtaToken(
  deviceId: string,
  releaseId: string,
  gatePhone: string | null = null,
  ttlMs = BRIDGE_OTA_DEFAULT_TOKEN_TTL_MS,
): string {
  return defaultTokenRegistry.issue(deviceId, releaseId, gatePhone, ttlMs);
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
  release: Pick<
    BridgeOtaRelease,
    'id' | 'version' | 'boardVariant' | 'sha256' | 'sizeBytes' | 'pqSig'
  >,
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
  if (release.pqSig !== null && release.pqSig !== undefined) {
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

  enrichRelease(
    deviceId: string,
    release: Pick<BridgeOtaRelease, 'id' | 'version' | 'boardVariant'>,
  ): BridgeOtaStatus | null {
    const entry = this.statuses.get(deviceId);
    if (!entry || entry.releaseId !== release.id) return entry ? { ...entry } : null;
    entry.version = release.version;
    entry.boardVariant = release.boardVariant;
    return { ...entry };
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
    const rawPercent =
      frame.percent !== undefined
        ? frame.percent
        : total > 0
          ? Math.min(100, Math.round((bytes / total) * 100))
          : 0;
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
    const bytes = frame.ok
      ? total > 0
        ? total
        : sameRelease
          ? prev.bytes
          : 0
      : sameRelease
        ? prev.bytes
        : 0;
    const percent = frame.ok ? 100 : sameRelease ? prev.percent : 0;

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
    if (!prev) return null;
    if (prev.state === 'rebooting') {
      const status: BridgeOtaStatus = {
        ...prev,
        state: 'succeeded',
        restarting: false,
        updatedAt: this.now().toISOString(),
      };
      this.statuses.set(deviceId, status);
      return { ...status };
    }
    if (prev.state === 'starting' || prev.state === 'downloading' || prev.state === 'verifying') {
      const status: BridgeOtaStatus = {
        ...prev,
        state: 'failed',
        restarting: false,
        error: 'interrupted_by_reconnect',
        updatedAt: this.now().toISOString(),
      };
      this.statuses.set(deviceId, status);
      return { ...status };
    }
    return { ...prev };
  }

  reset(deviceId: string): void {
    this.statuses.delete(deviceId);
  }

  clear(): void {
    this.statuses.clear();
  }
}

export interface GithubOtaVariantManifest {
  boardVariant: BridgeBoardVariant;
  ota: string;
  size: number;
  sha256: string;
  pqSig: BridgeOtaPqSig | null;
}

export interface GithubOtaVariantStatus {
  boardVariant: BridgeBoardVariant;
  version: string;
  filename: string;
  size: number;
  sha256: string;
  pqSig: BridgeOtaPqSig | null;
  alreadyImported: boolean;
  releaseId: string | null;
}

export interface GithubLatestBridgeRelease {
  repo: string;
  tag: string;
  version: string;
  publishedAt: string | null;
  releaseUrl: string | null;
  notes: string | null;
  variants: GithubOtaVariantStatus[];
}

export interface GithubImportBridgeReleaseResult {
  repo: string;
  tag: string;
  version: string;
  imported: BridgeOtaRelease[];
  skipped: BridgeOtaRelease[];
}

interface GithubReleaseAsset {
  name: string;
  browser_download_url?: string;
  url?: string;
  size?: number;
}

interface GithubReleasePayload {
  tag_name: string;
  html_url?: string | null;
  published_at?: string | null;
  body?: string | null;
  assets?: GithubReleaseAsset[];
}

interface CachedGithubLatest {
  expiresAt: number;
  repo: string;
  tag: string;
  version: string;
  publishedAt: string | null;
  releaseUrl: string | null;
  notes: string | null;
  variants: Partial<Record<BridgeBoardVariant, GithubOtaVariantManifest>>;
}

const githubLatestCache = new Map<string, CachedGithubLatest>();

/** Clears the in-memory GitHub latest-release cache (intended for tests). */
export function clearGithubOtaCache(): void {
  githubLatestCache.clear();
}

/** SSRF-safe validator allowing only HTTPS URLs on `github.com`, `api.github.com`, or `*.githubusercontent.com`. */
export function isAllowedGithubAssetUrl(rawUrl: string): boolean {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return false;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    return (
      host === 'github.com' || host === 'api.github.com' || host.endsWith('.githubusercontent.com')
    );
  } catch {
    return false;
  }
}

function githubOtaToken(): string {
  return (process.env.BRIDGE_OTA_GITHUB_TOKEN || process.env.GITHUB_TOKEN || '').trim();
}

function githubApiHeaders(): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'doorking-api',
  };
  const token = githubOtaToken();
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  return headers;
}

function githubFetchFor(
  fetchImpl: typeof fetch,
  timeoutMs: number,
  maxResponseBytes: number,
  followRedirects = true,
): typeof fetch {
  if (fetchImpl !== NATIVE_FETCH) return fetchImpl;
  return createSafeFetch({
    allowLocal: false,
    timeoutMs,
    maxResponseBytes,
    followRedirects,
    label: 'GitHub',
    validateUrl: (url) => {
      if (!isAllowedGithubAssetUrl(url.href)) {
        throw new BridgeOtaValidationError(
          'Disallowed GitHub OTA URL.',
          'BRIDGE_OTA_DISALLOWED_URL',
          'url',
        );
      }
    },
  });
}

async function fetchGithubReleaseJson(
  url: string,
  fetchImpl: typeof fetch,
): Promise<GithubReleasePayload> {
  const transport = githubFetchFor(fetchImpl, GITHUB_OTA_API_TIMEOUT_MS, 2 * 1024 * 1024);
  const res = await transport(url, {
    headers: githubApiHeaders(),
    signal: AbortSignal.timeout(GITHUB_OTA_API_TIMEOUT_MS),
  });
  if (!res.ok) {
    throw httpError(
      `GitHub release request failed (${res.status}).`,
      res.status === 404 ? 404 : 502,
    );
  }
  const data: unknown = await res.json();
  if (!isPlainObject(data) || typeof data.tag_name !== 'string' || !data.tag_name.trim()) {
    throw new BridgeOtaValidationError(
      'Invalid GitHub release payload.',
      'BRIDGE_OTA_INVALID_GITHUB_RELEASE',
    );
  }
  return data as unknown as GithubReleasePayload;
}

function findGithubAsset(release: GithubReleasePayload, name: string): GithubReleaseAsset | null {
  if (!Array.isArray(release.assets)) return null;
  for (const asset of release.assets) {
    if (
      asset &&
      typeof asset.name === 'string' &&
      asset.name === name &&
      (typeof asset.browser_download_url === 'string' || typeof asset.url === 'string')
    ) {
      return asset;
    }
  }
  return null;
}

async function readResponseWithByteCap(res: Response, maxBytes: number): Promise<Buffer> {
  const clRaw = res.headers?.get?.('content-length');
  if (clRaw !== null && clRaw !== undefined) {
    const cl = Number(clRaw);
    if (Number.isFinite(cl) && cl > maxBytes) {
      throw new BridgeOtaValidationError(
        `GitHub asset exceeds maximum allowed size (${maxBytes} bytes).`,
        'BRIDGE_OTA_INVALID_SIZE',
        'file',
      );
    }
  }
  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = (await reader.read()) as { done: boolean; value?: Uint8Array };
        if (done) break;
        if (!value) continue;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new BridgeOtaValidationError(
            `GitHub asset exceeds maximum allowed size (${maxBytes} bytes).`,
            'BRIDGE_OTA_INVALID_SIZE',
            'file',
          );
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    return Buffer.concat(chunks, total);
  }
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > maxBytes) {
    throw new BridgeOtaValidationError(
      `GitHub asset exceeds maximum allowed size (${maxBytes} bytes).`,
      'BRIDGE_OTA_INVALID_SIZE',
      'file',
    );
  }
  return buf;
}

const GITHUB_REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

export async function fetchGithubAssetBuffer(
  asset: GithubReleaseAsset,
  fetchImpl: typeof fetch,
  timeoutMs: number,
  maxBytes: number,
): Promise<Buffer> {
  const token = githubOtaToken();
  const transport = githubFetchFor(fetchImpl, timeoutMs, maxBytes, false);
  const redirectTransport = githubFetchFor(fetchImpl, timeoutMs, maxBytes, true);
  try {
    if (token && typeof asset.url === 'string' && isAllowedGithubAssetUrl(asset.url)) {
      let res = await transport(asset.url, {
        headers: {
          Accept: 'application/octet-stream',
          'User-Agent': 'doorking-api',
          Authorization: `Bearer ${token}`,
        },
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (GITHUB_REDIRECT_STATUSES.has(res.status)) {
        const location = res.headers?.get?.('location') ?? '';
        if (!isAllowedGithubAssetUrl(location)) {
          throw new BridgeOtaValidationError(
            `Disallowed GitHub asset redirect URL for ${asset.name}.`,
            'BRIDGE_OTA_DISALLOWED_URL',
            'url',
          );
        }
        res = await redirectTransport(location, {
          headers: { 'User-Agent': 'doorking-api' },
          signal: AbortSignal.timeout(timeoutMs),
        });
      }
      if (!res.ok) {
        throw httpError(`Failed to download GitHub asset ${asset.name} (${res.status}).`, 502);
      }
      return await readResponseWithByteCap(res, maxBytes);
    }

    const downloadUrl = asset.browser_download_url ?? '';
    if (!isAllowedGithubAssetUrl(downloadUrl)) {
      throw new BridgeOtaValidationError(
        `Disallowed GitHub asset URL for ${asset.name}.`,
        'BRIDGE_OTA_DISALLOWED_URL',
        'url',
      );
    }
    const res = await redirectTransport(downloadUrl, {
      headers: { 'User-Agent': 'doorking-api' },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      throw httpError(`Failed to download GitHub asset ${asset.name} (${res.status}).`, 502);
    }
    return await readResponseWithByteCap(res, maxBytes);
  } catch (err) {
    if (err && typeof err === 'object' && 'code' in err && err.code === 'RESPONSE_TOO_LARGE') {
      throw new BridgeOtaValidationError(
        `GitHub asset exceeds maximum allowed size (${maxBytes} bytes).`,
        'BRIDGE_OTA_INVALID_SIZE',
        'file',
      );
    }
    throw err;
  }
}

function parseOtaManifest(rawJson: unknown): {
  version: string;
  variants: Partial<Record<BridgeBoardVariant, GithubOtaVariantManifest>>;
} {
  if (!isPlainObject(rawJson)) {
    throw new BridgeOtaValidationError(
      'ota-manifest.json must be a JSON object.',
      'BRIDGE_OTA_INVALID_MANIFEST',
    );
  }
  const version = validateOtaVersion(rawJson.version);
  if (!isPlainObject(rawJson.variants)) {
    throw new BridgeOtaValidationError(
      'ota-manifest.json must contain a variants object.',
      'BRIDGE_OTA_INVALID_MANIFEST',
    );
  }
  const variants: Partial<Record<BridgeBoardVariant, GithubOtaVariantManifest>> = {};
  for (const key of BRIDGE_BOARD_VARIANTS) {
    const entry = rawJson.variants[key];
    if (entry === undefined || entry === null) continue;
    if (!isPlainObject(entry)) {
      throw new BridgeOtaValidationError(
        `Invalid manifest entry for ${key}.`,
        'BRIDGE_OTA_INVALID_MANIFEST',
      );
    }
    const boardVariant =
      entry.boardVariant !== undefined ? parseBoardVariant(entry.boardVariant) : key;
    if (boardVariant !== key) {
      throw new BridgeOtaValidationError(
        `Manifest variant key ${key} mismatches boardVariant ${boardVariant}.`,
        'BRIDGE_OTA_INVALID_MANIFEST',
      );
    }
    const ota = typeof entry.ota === 'string' ? entry.ota.trim() : '';
    if (!ota || ota.includes('/') || ota.includes('\\')) {
      throw new BridgeOtaValidationError(
        `Manifest entry for ${key} has invalid ota filename.`,
        'BRIDGE_OTA_INVALID_MANIFEST',
      );
    }
    const size = Number(entry.size);
    if (!Number.isInteger(size) || size < 1 || size > BRIDGE_OTA_MAX_BYTES) {
      throw new BridgeOtaValidationError(
        `Manifest entry for ${key} has invalid size.`,
        'BRIDGE_OTA_INVALID_MANIFEST',
      );
    }
    const sha256 = typeof entry.sha256 === 'string' ? entry.sha256.trim().toLowerCase() : '';
    if (!BRIDGE_OTA_SHA256_RE.test(sha256)) {
      throw new BridgeOtaValidationError(
        `Manifest entry for ${key} has invalid sha256.`,
        'BRIDGE_OTA_INVALID_MANIFEST',
      );
    }
    const pqSig = validatePqSig(entry.pqSig);
    variants[key] = { boardVariant, ota, size, sha256, pqSig };
  }
  if (Object.keys(variants).length === 0) {
    throw new BridgeOtaValidationError(
      'ota-manifest.json contains no supported board variants.',
      'BRIDGE_OTA_INVALID_MANIFEST',
    );
  }
  return { version, variants };
}

function parseSha256Sums(text: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = /^([0-9a-fA-F]{64})\s+\*?(.+)$/.exec(line);
    if (!match) continue;
    const hash = (match[1] ?? '').toLowerCase();
    const filename = (match[2] ?? '').trim();
    map.set(filename, hash);
    const base = path.posix.basename(filename);
    if (!map.has(base)) map.set(base, hash);
  }
  return map;
}

async function fetchManifestForRelease(
  release: GithubReleasePayload,
  fetchImpl: typeof fetch,
): Promise<{
  version: string;
  variants: Partial<Record<BridgeBoardVariant, GithubOtaVariantManifest>>;
}> {
  const manifestAsset = findGithubAsset(release, 'ota-manifest.json');
  if (!manifestAsset) {
    throw new BridgeOtaValidationError(
      'GitHub release is missing ota-manifest.json asset.',
      'BRIDGE_OTA_MISSING_MANIFEST',
    );
  }
  const buf = await fetchGithubAssetBuffer(
    manifestAsset,
    fetchImpl,
    GITHUB_OTA_API_TIMEOUT_MS,
    1_048_576,
  );
  let parsed: unknown;
  try {
    parsed = JSON.parse(buf.toString('utf8'));
  } catch {
    throw new BridgeOtaValidationError(
      'ota-manifest.json is not valid JSON.',
      'BRIDGE_OTA_INVALID_MANIFEST',
    );
  }
  return parseOtaManifest(parsed);
}

/**
 * Checks the latest GitHub release for `GITHUB_OTA_REPO`, parses `ota-manifest.json`,
 * caches the upstream result for 5 minutes (unless `refresh: true`), and cross-checks
 * existing local `bridge_ota_releases` rows by `(boardVariant, sha256)`.
 */
export async function fetchGithubLatestBridgeRelease(
  store: Store,
  opts: { refresh?: boolean; fetchImpl?: typeof fetch } = {},
): Promise<GithubLatestBridgeRelease> {
  const repo = GITHUB_OTA_REPO;
  const fetchImpl = opts.fetchImpl ?? fetch;
  const nowMs = Date.now();

  let cached = !opts.refresh ? githubLatestCache.get(repo) : undefined;
  if (cached && nowMs >= cached.expiresAt) {
    githubLatestCache.delete(repo);
    cached = undefined;
  }

  if (!cached) {
    const release = await fetchGithubReleaseJson(
      `https://api.github.com/repos/${repo}/releases/latest`,
      fetchImpl,
    );
    const manifest = await fetchManifestForRelease(release, fetchImpl);
    cached = {
      expiresAt: nowMs + GITHUB_OTA_CACHE_TTL_MS,
      repo,
      tag: release.tag_name,
      version: manifest.version,
      publishedAt: typeof release.published_at === 'string' ? release.published_at : null,
      releaseUrl: typeof release.html_url === 'string' ? release.html_url : null,
      notes: typeof release.body === 'string' ? release.body : null,
      variants: manifest.variants,
    };
    githubLatestCache.set(repo, cached);
  }

  const existing = await listGlobalGithubReleases(store);
  const variants: GithubOtaVariantStatus[] = [];
  for (const key of BRIDGE_BOARD_VARIANTS) {
    const v = cached.variants[key];
    if (!v) continue;
    const match = existing.find(
      (r) => r.boardVariant === v.boardVariant && r.sha256.toLowerCase() === v.sha256,
    );
    variants.push({
      boardVariant: v.boardVariant,
      version: cached.version,
      filename: v.ota,
      size: v.size,
      sha256: v.sha256,
      pqSig: v.pqSig,
      alreadyImported: Boolean(match),
      releaseId: match ? match.id : null,
    });
  }

  return {
    repo: cached.repo,
    tag: cached.tag,
    version: cached.version,
    publishedAt: cached.publishedAt,
    releaseUrl: cached.releaseUrl,
    notes: cached.notes,
    variants,
  };
}

/**
 * Downloads and verifies bridge OTA firmware binaries from a GitHub release (latest or specific `tag`),
 * checks SHA-256 against `ota-manifest.json` (and `SHA256SUMS` if present), deduplicates against
 * existing `(boardVariant, sha256)` rows, and stores newly imported releases via `createOtaRelease`.
 */
export async function importGithubBridgeRelease(
  store: Store,
  userId: string,
  opts: {
    tag?: string;
    boardVariant?: unknown;
    fetchImpl?: typeof fetch;
    mediaDir?: string;
  } = {},
): Promise<GithubImportBridgeReleaseResult> {
  const repo = GITHUB_OTA_REPO;
  const fetchImpl = opts.fetchImpl ?? fetch;
  const mediaDir = opts.mediaDir ?? DEFAULT_MEDIA_DIR;

  let releaseUrl = `https://api.github.com/repos/${repo}/releases/latest`;
  if (opts.tag !== undefined && opts.tag !== null && opts.tag !== '') {
    const trimmedTag = typeof opts.tag === 'string' ? opts.tag.trim() : '';
    if (!GITHUB_OTA_TAG_RE.test(trimmedTag)) {
      throw new BridgeOtaValidationError(
        'tag must match ^v?[0-9A-Za-z._-]{1,40}$.',
        'BRIDGE_OTA_INVALID_TAG',
        'tag',
      );
    }
    releaseUrl = `https://api.github.com/repos/${repo}/releases/tags/${encodeURIComponent(trimmedTag)}`;
  }

  const release = await fetchGithubReleaseJson(releaseUrl, fetchImpl);
  const manifest = await fetchManifestForRelease(release, fetchImpl);

  let targetVariants: GithubOtaVariantManifest[];
  if (opts.boardVariant !== undefined && opts.boardVariant !== null && opts.boardVariant !== '') {
    const wanted = parseBoardVariant(opts.boardVariant);
    const entry = manifest.variants[wanted];
    if (!entry) {
      throw new BridgeOtaValidationError(
        `GitHub release does not contain firmware for ${wanted}.`,
        'BRIDGE_OTA_MISSING_VARIANT',
        'boardVariant',
      );
    }
    targetVariants = [entry];
  } else {
    targetVariants = BRIDGE_BOARD_VARIANTS.map((k) => manifest.variants[k]).filter(
      (v): v is GithubOtaVariantManifest => Boolean(v),
    );
  }

  const sha256SumsAsset = findGithubAsset(release, 'SHA256SUMS');
  if (!sha256SumsAsset) {
    throw new BridgeOtaValidationError(
      'GitHub release is missing required SHA256SUMS asset.',
      'BRIDGE_OTA_MISSING_SHA256SUMS',
      'sha256',
    );
  }
  const sumsBuf = await fetchGithubAssetBuffer(
    sha256SumsAsset,
    fetchImpl,
    GITHUB_OTA_API_TIMEOUT_MS,
    262_144,
  );
  const sha256Sums = parseSha256Sums(sumsBuf.toString('utf8'));

  const existingReleases = await listGlobalGithubReleases(store);
  const imported: BridgeOtaRelease[] = [];
  const skipped: BridgeOtaRelease[] = [];
  const notes =
    typeof release.body === 'string' && release.body.trim()
      ? release.body.trim().slice(0, 1000)
      : null;

  for (const variant of targetVariants) {
    const existing = existingReleases.find(
      (r) => r.boardVariant === variant.boardVariant && r.sha256.toLowerCase() === variant.sha256,
    );
    if (existing) {
      skipped.push(existing);
      continue;
    }

    const binAsset = findGithubAsset(release, variant.ota);
    if (!binAsset) {
      throw new BridgeOtaValidationError(
        `GitHub release is missing asset ${variant.ota}.`,
        'BRIDGE_OTA_MISSING_ASSET',
      );
    }

    const binary = await fetchGithubAssetBuffer(
      binAsset,
      fetchImpl,
      GITHUB_OTA_DOWNLOAD_TIMEOUT_MS,
      GITHUB_OTA_DOWNLOAD_MAX_BYTES,
    );
    const computedSha256 = crypto.createHash('sha256').update(binary).digest('hex');
    if (computedSha256 !== variant.sha256) {
      throw new BridgeOtaValidationError(
        `Downloaded ${variant.ota} SHA-256 (${computedSha256}) does not match manifest (${variant.sha256}).`,
        'BRIDGE_OTA_SHA256_MISMATCH',
        'sha256',
      );
    }
    const expectedFromSums =
      sha256Sums.get(variant.ota) ?? sha256Sums.get(path.posix.basename(variant.ota));
    if (!expectedFromSums || expectedFromSums !== computedSha256) {
      throw new BridgeOtaValidationError(
        `Downloaded ${variant.ota} SHA-256 (${computedSha256}) does not match SHA256SUMS.`,
        'BRIDGE_OTA_SHA256_MISMATCH',
        'sha256',
      );
    }

    try {
      const created = await createOtaRelease(store, {
        version: manifest.version,
        boardVariant: variant.boardVariant,
        binary,
        sha256: computedSha256,
        notes,
        pqSig: variant.pqSig ?? null,
        uploadedBy: userId,
        gatePhone: null,
        source: 'github',
        mediaDir,
      });
      imported.push(created);
    } catch (err) {
      if (err instanceof BridgeOtaValidationError && err.code === 'BRIDGE_OTA_CONFLICT') {
        // Concurrent import won the unique index; re-fetch the winning row (A4-05).
        const winner = await one<BridgeOtaReleaseRow>(
          store,
          `SELECT ${SELECT_RELEASE_COLS}
           FROM bridge_ota_releases
           WHERE board_variant = $1 AND sha256 = $2
             AND gate_phone IS NULL AND source = 'github' AND quarantined_at IS NULL
           LIMIT 1`,
          [variant.boardVariant, computedSha256],
        );
        if (!winner) {
          throw new Error(
            `Concurrent GitHub OTA import conflict for ${variant.boardVariant} (${computedSha256}); retry import.`,
            { cause: err },
          );
        }
        skipped.push(rowToRelease(winner));
        continue;
      }
      throw err;
    }
  }

  return {
    repo,
    tag: release.tag_name,
    version: manifest.version,
    imported,
    skipped,
  };
}

export interface GithubMergedBridgeBinary {
  version: string;
  tag: string;
  variant: BridgeBoardVariant;
  filename: string;
  sha256: string;
  bytes: Buffer;
}

/**
 * Downloads a SHA-256-verified merged firmware binary (`dks-bridge-<variant>-merged.bin`)
 * from a GitHub release (latest or specific `tag`) using SSRF-safe GitHub fetch helpers.
 */
export interface GithubAppBridgeBinary {
  version: string;
  tag: string;
  boardVariant: BridgeBoardVariant;
  filename: string;
  sha256: string;
  bytes: Buffer;
}

async function fetchGithubVerifiedBridgeBinary(opts: {
  repo?: string;
  variant: BridgeBoardVariant;
  tag?: string;
  filename: string;
  maxBytes: number;
  fetchImpl?: typeof fetch;
}): Promise<{
  version: string;
  tag: string;
  variant: BridgeBoardVariant;
  filename: string;
  sha256: string;
  bytes: Buffer;
}> {
  const variant = parseBoardVariant(opts.variant);
  const repo = (opts.repo ?? GITHUB_OTA_REPO).trim();
  if (!GITHUB_OTA_REPO_RE.test(repo)) {
    throw new BridgeOtaValidationError(
      'Invalid GitHub repository.',
      'BRIDGE_OTA_INVALID_REPO',
      'repo',
    );
  }
  const fetchImpl = opts.fetchImpl ?? fetch;

  let releaseUrl = `https://api.github.com/repos/${repo}/releases/latest`;
  let fallbackUrl: string | null = null;
  if (opts.tag !== undefined && opts.tag !== null && opts.tag !== '') {
    const trimmedTag = typeof opts.tag === 'string' ? opts.tag.trim() : '';
    if (trimmedTag && trimmedTag.toLowerCase() !== 'latest') {
      if (!GITHUB_OTA_TAG_RE.test(trimmedTag)) {
        throw new BridgeOtaValidationError(
          'tag must match ^v?[0-9A-Za-z._-]{1,40}$.',
          'BRIDGE_OTA_INVALID_TAG',
          'tag',
        );
      }
      const prefixed = /^v/i.test(trimmedTag) ? trimmedTag : `v${trimmedTag}`;
      releaseUrl = `https://api.github.com/repos/${repo}/releases/tags/${encodeURIComponent(prefixed)}`;
      if (prefixed !== trimmedTag) {
        fallbackUrl = `https://api.github.com/repos/${repo}/releases/tags/${encodeURIComponent(trimmedTag)}`;
      }
    }
  }

  let release: GithubReleasePayload;
  try {
    release = await fetchGithubReleaseJson(releaseUrl, fetchImpl);
  } catch (err) {
    if (fallbackUrl && (err as { status?: number } | null)?.status === 404) {
      release = await fetchGithubReleaseJson(fallbackUrl, fetchImpl);
    } else {
      throw err;
    }
  }

  const { filename } = opts;
  const sha256SumsAsset = findGithubAsset(release, 'SHA256SUMS');
  if (!sha256SumsAsset) {
    throw new BridgeOtaValidationError(
      'GitHub release is missing SHA256SUMS asset.',
      'BRIDGE_OTA_MISSING_ASSET',
    );
  }
  const binAsset = findGithubAsset(release, filename);
  if (!binAsset) {
    throw new BridgeOtaValidationError(
      `GitHub release is missing asset ${filename}.`,
      'BRIDGE_OTA_MISSING_ASSET',
    );
  }

  const sumsBuf = await fetchGithubAssetBuffer(
    sha256SumsAsset,
    fetchImpl,
    GITHUB_OTA_API_TIMEOUT_MS,
    262_144,
  );
  const sha256Sums = parseSha256Sums(sumsBuf.toString('utf8'));
  const expectedSha256 = sha256Sums.get(filename);
  if (!expectedSha256) {
    throw new BridgeOtaValidationError(
      `SHA256SUMS does not list ${filename}.`,
      'BRIDGE_OTA_CHECKSUM_MISSING',
      'sha256',
    );
  }

  const bytes = await fetchGithubAssetBuffer(
    binAsset,
    fetchImpl,
    GITHUB_OTA_DOWNLOAD_TIMEOUT_MS,
    opts.maxBytes,
  );
  const computedSha256 = crypto.createHash('sha256').update(bytes).digest('hex');
  if (computedSha256 !== expectedSha256) {
    throw new BridgeOtaValidationError(
      `Downloaded ${filename} SHA-256 (${computedSha256}) does not match SHA256SUMS (${expectedSha256}).`,
      'BRIDGE_OTA_CHECKSUM_MISMATCH',
      'sha256',
    );
  }

  const version = release.tag_name.replace(/^v/i, '') || release.tag_name;
  return {
    version,
    tag: release.tag_name,
    variant,
    filename,
    sha256: computedSha256,
    bytes,
  };
}

/**
 * Downloads a SHA-256-verified merged firmware binary (`dks-bridge-<variant>-merged.bin`)
 * from a GitHub release (latest or specific `tag`) using SSRF-safe GitHub fetch helpers.
 */
export async function fetchGithubMergedBridgeBinary(opts?: {
  repo?: string;
  variant: BridgeBoardVariant;
  tag?: string;
  fetchImpl?: typeof fetch;
}): Promise<GithubMergedBridgeBinary> {
  const variant = parseBoardVariant(opts?.variant);
  return fetchGithubVerifiedBridgeBinary({
    repo: opts?.repo,
    variant,
    tag: opts?.tag,
    filename: `dks-bridge-${variant}-merged.bin`,
    maxBytes: GITHUB_MERGED_DOWNLOAD_MAX_BYTES,
    fetchImpl: opts?.fetchImpl,
  });
}

/**
 * Downloads a SHA-256-verified app-only firmware binary (`dks-bridge-<variant>.bin`)
 * from a GitHub release (latest or specific `version`/`tag`) for USB-C App-Only (`0x30000`)
 * and BLE OTA flashing using SSRF-safe GitHub fetch helpers.
 */
export async function fetchGithubAppBridgeBinary(
  variantOrOpts:
    | BridgeBoardVariant
    | {
        repo?: string;
        variant: BridgeBoardVariant;
        version?: string;
        tag?: string;
        fetchImpl?: typeof fetch;
      },
  version?: string,
  opts?: { repo?: string; fetchImpl?: typeof fetch },
): Promise<GithubAppBridgeBinary> {
  const resolved =
    typeof variantOrOpts === 'object' && variantOrOpts !== null
      ? variantOrOpts
      : { variant: variantOrOpts, version, repo: opts?.repo, fetchImpl: opts?.fetchImpl };
  const boardVariant = parseBoardVariant(resolved.variant);
  const res = await fetchGithubVerifiedBridgeBinary({
    repo: resolved.repo,
    variant: boardVariant,
    tag: resolved.tag ?? resolved.version,
    filename: `dks-bridge-${boardVariant}.bin`,
    maxBytes: GITHUB_OTA_DOWNLOAD_MAX_BYTES,
    fetchImpl: resolved.fetchImpl,
  });
  return {
    version: res.version,
    tag: res.tag,
    boardVariant: res.variant,
    filename: res.filename,
    sha256: res.sha256,
    bytes: res.bytes,
  };
}

function compareBridgeVersions(a: string, b: string): number {
  const normA = a.replace(/^v/i, '');
  const normB = b.replace(/^v/i, '');
  const partsA = normA.split(/[-+]/, 1)[0]?.split('.').map(Number) ?? [];
  const partsB = normB.split(/[-+]/, 1)[0]?.split('.').map(Number) ?? [];
  const allNumeric =
    partsA.length > 0 &&
    partsB.length > 0 &&
    partsA.every((n) => Number.isFinite(n)) &&
    partsB.every((n) => Number.isFinite(n));
  if (allNumeric) {
    const len = Math.max(partsA.length, partsB.length);
    for (let i = 0; i < len; i++) {
      const diff = (partsA[i] ?? 0) - (partsB[i] ?? 0);
      if (diff !== 0) return diff;
    }
    const preA = normA.includes('-');
    const preB = normB.includes('-');
    if (preA !== preB) return preA ? -1 : 1;
  }
  return normA.localeCompare(normB, undefined, { numeric: true });
}

function pickHighestVersionRow(rows: BridgeOtaReleaseRow[]): BridgeOtaReleaseRow | undefined {
  let best = rows[0];
  for (let i = 1; i < rows.length; i++) {
    const candidate = rows[i];
    if (best && candidate && compareBridgeVersions(candidate.version, best.version) > 0) {
      best = candidate;
    }
  }
  return best;
}

/**
 * Resolves an OTA release for `boardVariant` by `'latest'` or a specific version string
 * (with leading `'v'` stripped). Checks local DB first — active gate-scoped custom releases,
 * then active global releases (picking the highest version for `'latest'`) — and falls back to
 * a fresh SHA256SUMS-verified GitHub Release import when no stored release matches.
 */
export async function resolveBridgeOtaRelease(
  store: Store,
  opts: {
    boardVariant: BridgeBoardVariant;
    version: string;
    gatePhone?: string | null;
    mediaDir?: string;
    fetchImpl?: typeof fetch;
  },
): Promise<BridgeOtaRelease | null> {
  const boardVariant = parseBoardVariant(opts.boardVariant);
  const raw = opts.version.trim();
  const isLatest = raw.toLowerCase() === 'latest';
  const normalized = isLatest ? 'latest' : raw.replace(/^v/i, '');
  if (!normalized) return null;

  const mediaDir = opts.mediaDir ?? DEFAULT_MEDIA_DIR;
  const gatePhone =
    typeof opts.gatePhone === 'string' ? opts.gatePhone.replace(/\D/g, '') || null : null;

  // Precedence (A2-05, A3-01): (1) gate-scoped custom -> (2) global -> (3) fresh GitHub SHA256SUMS-verified import.
  if (gatePhone) {
    const gateCustomRows = await all<BridgeOtaReleaseRow>(
      store,
      `SELECT ${SELECT_RELEASE_COLS}
       FROM bridge_ota_releases
       WHERE board_variant = $1 AND gate_phone = $2 AND source = 'custom' AND quarantined_at IS NULL
       ORDER BY created_at DESC, id DESC`,
      [boardVariant, gatePhone],
    );
    const gateHit = isLatest
      ? pickHighestVersionRow(gateCustomRows)
      : gateCustomRows.find((r) => r.version.replace(/^v/i, '') === normalized);
    if (gateHit) return rowToRelease(gateHit);
  }

  const globalRows = await all<BridgeOtaReleaseRow>(
    store,
    `SELECT ${SELECT_RELEASE_COLS}
     FROM bridge_ota_releases
     WHERE board_variant = $1 AND gate_phone IS NULL AND quarantined_at IS NULL
     ORDER BY created_at DESC, id DESC`,
    [boardVariant],
  );
  const globalHit = isLatest
    ? pickHighestVersionRow(globalRows)
    : globalRows.find((r) => r.version.replace(/^v/i, '') === normalized);
  if (globalHit) return rowToRelease(globalHit);

  try {
    const pulled = await importGithubBridgeRelease(store, 'bridge_console', {
      ...(isLatest ? {} : { tag: `v${normalized}` }),
      boardVariant,
      mediaDir,
      fetchImpl: opts.fetchImpl,
    });
    return pulled.imported[0] ?? pulled.skipped[0] ?? null;
  } catch (err) {
    logger('bridge')
      .warn`GitHub OTA fetch failed for ${boardVariant} (${normalized}): ${(err as Error).message}`;
    return null;
  }
}
