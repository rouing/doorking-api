/**
 * @module src/branding
 *
 * Per-gate custom logo storage, strict image validation, optional ffmpeg PNG normalization, and dynamic sign-in
 * branding resolution (single-gate auto-branding, explicit `?gate=<slug>` lookup, and pre-login user lookup).
 */
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { all, one, phoneDigits, run, type Store } from './db.ts';
import { httpError } from './errors.ts';
import { userKey } from './users.ts';
import type { GateBranding, LogoMode } from './types.ts';

export type { GateBranding, LogoMode };

export type LogoMime = 'image/png' | 'image/jpeg' | 'image/webp';

export interface GateLogoMeta {
  phone: string;
  token: string;
  logoUrl: string;
  logoMode: LogoMode;
  slug: string | null;
  updatedAt: string;
}

export interface GateLogoBinary {
  mime: string;
  bytes: Buffer;
  logoMode: LogoMode;
  slug: string | null;
  token: string;
}

export const MAX_LOGO_BYTES = 512 * 1024;
export const MAX_LOGO_DIM = 4096;
export const MAX_LOGO_PIXELS = 8_000_000;
export const ALLOWED_LOGO_MIMES = new Set<string>(['image/png', 'image/jpeg', 'image/webp']);
export const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
export const LOGO_TOKEN_RE = /^[0-9a-f]{32}$/;

const BASE64_DATA_URI_PREFIX_RE = /^data:image\/(?:png|jpeg|webp);base64,/i;
const STRICT_BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const FFMPEG_TIMEOUT_MS = 8000;
const FFMPEG_MAX_BUFFER = 2 * 1024 * 1024;

interface LogoMetaRow {
  phone: string;
  token: string;
  slug: string | null;
  logo_mode: string;
  updated_at: string | Date;
}

interface LogoBinaryRow {
  mime: string;
  bytes: Buffer;
  logo_mode: string;
  slug: string | null;
  token: string;
}

interface BrandingRow {
  token: string;
  slug: string | null;
  logo_mode: string;
  site_name: string | null;
}

const normalizeStoredMode = (raw: string): LogoMode => (raw === 'replace_name' ? 'replace_name' : 'with_name');
const toIsoString = (value: string | Date): string => (value instanceof Date ? value.toISOString() : String(value));

/** Returns the public immutable branding URL for an opaque 32-hex logo token. */
export function logoUrlForToken(token: string): string {
  return `/api/branding/${token}`;
}

function toLogoMeta(row: LogoMetaRow): GateLogoMeta {
  return {
    phone: row.phone,
    token: row.token,
    logoUrl: logoUrlForToken(row.token),
    logoMode: normalizeStoredMode(row.logo_mode),
    slug: row.slug,
    updatedAt: toIsoString(row.updated_at),
  };
}

function toBranding(row: BrandingRow): GateBranding {
  return {
    siteName: (row.site_name || '').trim(),
    logoUrl: logoUrlForToken(row.token),
    logoMode: normalizeStoredMode(row.logo_mode),
    slug: row.slug,
  };
}

function isPgUniqueViolation(err: unknown): boolean {
  return Boolean(err && typeof err === 'object' && (err as { code?: unknown }).code === '23505');
}

/** Validates and normalizes an optional branding URL slug; blank/nullish values return null. */
export function normalizeLogoSlug(raw: unknown): string | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== 'string') {
    throw httpError('Branding URL slug must be 1-64 lowercase letters, numbers, or hyphens', 400);
  }
  const normalized = raw.trim().toLowerCase();
  if (!normalized) return null;
  if (!SLUG_RE.test(normalized)) {
    throw httpError('Branding URL slug must be 1-64 lowercase letters, numbers, or hyphens', 400);
  }
  return normalized;
}

/** Validates a requested logo display mode. */
function checkLogoMode(raw: unknown): LogoMode {
  if (raw === 'with_name' || raw === 'replace_name') return raw;
  throw httpError('Logo display mode must be "with_name" or "replace_name"', 400);
}

/** Strictly decodes a base64 logo string (with optional raster data-URI prefix) and enforces MAX_LOGO_BYTES. */
export function decodeLogoBase64(raw: string): Buffer {
  const stripped = String(raw || '').trim().replace(BASE64_DATA_URI_PREFIX_RE, '').replace(/\s+/g, '');
  if (!stripped || stripped.length % 4 !== 0 || !STRICT_BASE64_RE.test(stripped)) {
    throw httpError('Logo image must be valid base64 data', 400);
  }
  const pad = stripped.endsWith('==') ? 2 : stripped.endsWith('=') ? 1 : 0;
  const decodedLength = (stripped.length / 4) * 3 - pad;
  if (decodedLength <= 0) throw httpError('Logo image is empty', 400);
  if (decodedLength > MAX_LOGO_BYTES) throw httpError('Logo image must be 512 KB or smaller', 413);
  const bytes = Buffer.from(stripped, 'base64');
  if (bytes.length === 0) throw httpError('Logo image is empty', 400);
  if (bytes.length > MAX_LOGO_BYTES) throw httpError('Logo image must be 512 KB or smaller', 413);
  return bytes;
}

function isPngMagic(bytes: Buffer): boolean {
  return bytes.length >= 8
    && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
    && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a;
}

function detectImageMime(bytes: Buffer): LogoMime | null {
  if (isPngMagic(bytes)) return 'image/png';
  if (bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.length >= 16 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') {
    return 'image/webp';
  }
  return null;
}

function parsePngDimensions(bytes: Buffer): { width: number; height: number } {
  if (bytes.length < 24 || bytes.readUInt32BE(8) !== 13 || bytes.toString('ascii', 12, 16) !== 'IHDR') {
    throw httpError('Could not read PNG image dimensions', 400);
  }
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
}

function parseJpegDimensions(bytes: Buffer): { width: number; height: number } {
  let offset = 2;
  while (offset + 1 < bytes.length) {
    if (bytes[offset] !== 0xff) break;
    while (offset < bytes.length && bytes[offset] === 0xff) offset++;
    if (offset >= bytes.length) break;
    const marker = bytes[offset++];
    if (marker === 0xd9 || marker === 0xda) break;
    if ((marker >= 0xd0 && marker <= 0xd8) || marker === 0x01) continue;
    if (offset + 2 > bytes.length) break;
    const segLen = bytes.readUInt16BE(offset);
    if (segLen < 2 || offset + segLen > bytes.length) break;
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      if (segLen < 7) break;
      return { height: bytes.readUInt16BE(offset + 3), width: bytes.readUInt16BE(offset + 5) };
    }
    offset += segLen;
  }
  throw httpError('Could not read JPEG image dimensions', 400);
}

function parseWebpDimensions(bytes: Buffer): { width: number; height: number } {
  let offset = 12;
  while (offset + 8 <= bytes.length) {
    const chunk = bytes.toString('ascii', offset, offset + 4);
    const chunkSize = bytes.readUInt32LE(offset + 4);
    const dataStart = offset + 8;
    if (chunk === 'VP8 ') {
      const validKeyFrame = dataStart + 10 <= bytes.length
        && (bytes[dataStart] & 1) === 0
        && bytes[dataStart + 3] === 0x9d && bytes[dataStart + 4] === 0x01 && bytes[dataStart + 5] === 0x2a;
      if (!validKeyFrame) break;
      return {
        width: bytes.readUInt16LE(dataStart + 6) & 0x3fff,
        height: bytes.readUInt16LE(dataStart + 8) & 0x3fff,
      };
    }
    if (chunk === 'VP8L') {
      if (dataStart + 5 > bytes.length || bytes[dataStart] !== 0x2f) break;
      const bits = bytes.readUInt32LE(dataStart + 1);
      return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
    }
    if (chunk === 'VP8X') {
      if (dataStart + 10 > bytes.length) break;
      const width = (bytes[dataStart + 4] | (bytes[dataStart + 5] << 8) | (bytes[dataStart + 6] << 16)) + 1;
      const height = (bytes[dataStart + 7] | (bytes[dataStart + 8] << 8) | (bytes[dataStart + 9] << 16)) + 1;
      return { width, height };
    }
    const next = dataStart + chunkSize + (chunkSize & 1);
    if (next <= offset || next > bytes.length) break;
    offset = next;
  }
  throw httpError('Could not read WebP image dimensions', 400);
}

function parseImageDimensions(bytes: Buffer, mime: LogoMime): { width: number; height: number } {
  if (mime === 'image/png') return parsePngDimensions(bytes);
  if (mime === 'image/jpeg') return parseJpegDimensions(bytes);
  return parseWebpDimensions(bytes);
}

/**
 * Strictly validates decoded logo bytes against declared MIME, magic bytes, byte cap, and dimension/pixel caps.
 * Rejects SVG and mismatched file signatures.
 */
export function validateLogoBinary(
  bytes: Buffer,
  declaredMime: string,
): { mime: LogoMime; width: number; height: number } {
  if (!Buffer.isBuffer(bytes) || bytes.length === 0) throw httpError('Logo image is empty', 400);
  if (bytes.length > MAX_LOGO_BYTES) throw httpError('Logo image must be 512 KB or smaller', 413);
  const declared = String(declaredMime || '').trim().toLowerCase();
  if (!ALLOWED_LOGO_MIMES.has(declared)) throw httpError('Logo must be a PNG, JPEG, or WebP image', 400);
  const detected = detectImageMime(bytes);
  if (!detected) throw httpError('Logo image is not a valid PNG, JPEG, or WebP file', 400);
  if (detected !== declared) throw httpError('Logo file contents do not match the declared image type', 400);
  const { width, height } = parseImageDimensions(bytes, detected);
  if (width <= 0 || height <= 0 || width > MAX_LOGO_DIM || height > MAX_LOGO_DIM || width * height > MAX_LOGO_PIXELS) {
    throw httpError('Logo image dimensions exceed the maximum allowed size', 400);
  }
  return { mime: detected, width, height };
}

/**
 * Re-encodes and scales a validated logo to `<= 256x256` metadata-stripped PNG via ffmpeg when available.
 * Falls back cleanly to the already-validated original bytes if ffmpeg is missing or fails.
 */
export function normalizeLogoToPng(
  bytes: Buffer,
  mime: LogoMime,
  ffmpegPath?: string,
): Promise<{ mime: LogoMime; bytes: Buffer }> {
  const bin = ffmpegPath && ffmpegPath.trim() ? ffmpegPath.trim() : 'ffmpeg';
  const args = [
    '-hide_banner', '-loglevel', 'error',
    '-i', 'pipe:0',
    '-vf', "scale='min(256,iw)':'min(256,ih)':force_original_aspect_ratio=decrease",
    '-frames:v', '1',
    '-map_metadata', '-1',
    '-f', 'image2pipe',
    '-vcodec', 'png',
    'pipe:1',
  ];
  return new Promise((resolve) => {
    let settled = false;
    const finish = (out: { mime: LogoMime; bytes: Buffer }) => {
      if (settled) return;
      settled = true;
      resolve(out);
    };
    const child = execFile(
      bin,
      args,
      { encoding: 'buffer', timeout: FFMPEG_TIMEOUT_MS, maxBuffer: FFMPEG_MAX_BUFFER },
      (err, stdout) => {
        if (err || !Buffer.isBuffer(stdout) || stdout.length === 0 || stdout.length > MAX_LOGO_BYTES || !isPngMagic(stdout)) {
          finish({ mime, bytes });
          return;
        }
        finish({ mime: 'image/png', bytes: stdout });
      },
    );
    child.on('error', () => finish({ mime, bytes }));
    if (child.stdin) {
      child.stdin.on('error', () => {});
      child.stdin.end(bytes);
    }
  });
}

/** Returns logo metadata for one gate, or null when no logo is uploaded. */
export async function getGateLogoMeta(store: Store, phone: string): Promise<GateLogoMeta | null> {
  const key = phoneDigits(phone);
  if (!key) return null;
  const row = await one<LogoMetaRow>(
    store,
    'SELECT phone, token, slug, logo_mode, updated_at FROM gate_logos WHERE phone = $1',
    [key],
  );
  return row ? toLogoMeta(row) : null;
}

/** Batch-loads logo metadata for a list of gate phones to avoid N+1 queries on `GET /api/gates`. */
export async function getGateLogoMetaMap(store: Store, phones: string[]): Promise<Map<string, GateLogoMeta>> {
  const keys = [...new Set(phones.map(phoneDigits).filter(Boolean))];
  if (!keys.length) return new Map();
  const rows = await all<LogoMetaRow>(
    store,
    'SELECT phone, token, slug, logo_mode, updated_at FROM gate_logos WHERE phone = ANY($1::text[])',
    [keys],
  );
  return new Map(rows.map((row) => [row.phone, toLogoMeta(row)]));
}

/** Loads raw logo bytes and MIME type by opaque 32-hex token (for `GET /api/branding/:token`). */
export async function getGateLogoByToken(store: Store, token: string): Promise<{ mime: string; bytes: Buffer } | null> {
  if (typeof token !== 'string' || !LOGO_TOKEN_RE.test(token)) return null;
  const row = await one<{ mime: string; bytes: Buffer }>(
    store,
    'SELECT mime, bytes FROM gate_logos WHERE token = $1',
    [token],
  );
  return row ? { mime: row.mime, bytes: Buffer.from(row.bytes) } : null;
}

/** Loads raw logo bytes and metadata by gate phone (used by the email outbox sender for inline CID embedding). */
export async function getGateLogoByPhone(store: Store, phone: string): Promise<GateLogoBinary | null> {
  const key = phoneDigits(phone);
  if (!key) return null;
  const row = await one<LogoBinaryRow>(
    store,
    'SELECT mime, bytes, logo_mode, slug, token FROM gate_logos WHERE phone = $1',
    [key],
  );
  if (!row) return null;
  return {
    mime: row.mime,
    bytes: Buffer.from(row.bytes),
    logoMode: normalizeStoredMode(row.logo_mode),
    slug: row.slug,
    token: row.token,
  };
}

async function getGateBrandingByPhone(store: Store, phone: string): Promise<GateBranding | null> {
  const row = await one<BrandingRow>(
    store,
    `SELECT gl.token, gl.slug, gl.logo_mode, COALESCE(p.data->'gateConfig'->>'siteName', '') AS site_name
     FROM gate_logos gl
     JOIN managed_gates mg ON mg.phone = gl.phone AND mg.verified = true
     LEFT JOIN prefs p ON p.phone = gl.phone
     WHERE gl.phone = $1`,
    [phone],
  );
  return row ? toBranding(row) : null;
}

/** Resolves public sign-in branding for a verified gate phone number, or null when no logo is configured. */
export async function getGateBranding(store: Store, phone: string): Promise<GateBranding | null> {
  const key = phoneDigits(phone);
  if (!key) return null;
  return getGateBrandingByPhone(store, key);
}

/** Resolves the verified gate phone number matching a branding URL slug (`?gate=<slug>`), or null. */
export async function getGatePhoneBySlug(store: Store, slug: string): Promise<string | null> {
  const key = String(slug || '').trim().toLowerCase();
  if (!SLUG_RE.test(key)) return null;
  const row = await one<{ phone: string }>(
    store,
    `SELECT gl.phone
     FROM gate_logos gl
     JOIN managed_gates mg ON mg.phone = gl.phone AND mg.verified = true
     WHERE gl.slug = $1`,
    [key],
  );
  return row ? row.phone : null;
}

/** Resolves public sign-in branding by gate URL slug (`?gate=<slug>`) for verified gates only. */
export async function getGateBrandingBySlug(store: Store, slug: string): Promise<GateBranding | null> {
  const key = String(slug || '').trim().toLowerCase();
  if (!SLUG_RE.test(key)) return null;
  const row = await one<BrandingRow>(
    store,
    `SELECT gl.token, gl.slug, gl.logo_mode, COALESCE(p.data->'gateConfig'->>'siteName', '') AS site_name
     FROM gate_logos gl
     JOIN managed_gates mg ON mg.phone = gl.phone AND mg.verified = true
     LEFT JOIN prefs p ON p.phone = gl.phone
     WHERE gl.slug = $1`,
    [key],
  );
  return row ? toBranding(row) : null;
}

/** Resolves sign-in branding automatically when the server manages exactly one verified gate with a logo. */
export async function getSingleGateBranding(store: Store): Promise<GateBranding | null> {
  const gates = await all<{ phone: string }>(
    store,
    'SELECT phone FROM managed_gates WHERE verified = true LIMIT 2',
  );
  if (gates.length !== 1) return null;
  return getGateBrandingByPhone(store, gates[0].phone);
}

/**
 * Resolves dynamic sign-in branding for a username or confirmed email when the user belongs to exactly one verified
 * gate (across staff `gate_access` and enabled `resident_portal` memberships) and that gate has a logo.
 */
export async function getUserSingleGateBranding(store: Store, identifier: string): Promise<GateBranding | null> {
  const trimmed = String(identifier || '').trim();
  if (!trimmed) return null;
  const uname = userKey(trimmed);
  const userRow = await one<{ username: string }>(
    store,
    `SELECT username FROM users
     WHERE username = $1
        OR (email IS NOT NULL AND email <> '' AND LOWER(email) = LOWER($2))
     LIMIT 1`,
    [uname, trimmed],
  );
  if (!userRow) return null;
  const gates = await all<{ phone: string }>(
    store,
    `SELECT DISTINCT mg.phone
     FROM managed_gates mg
     WHERE mg.verified = true
       AND (
         EXISTS (SELECT 1 FROM gate_access ga WHERE ga.phone = mg.phone AND ga.username = $1)
         OR EXISTS (SELECT 1 FROM resident_portal rp WHERE rp.phone = mg.phone AND rp.username = $1 AND rp.enabled = true)
       )
     LIMIT 2`,
    [userRow.username],
  );
  if (gates.length !== 1) return null;
  return getGateBrandingByPhone(store, gates[0].phone);
}

/**
 * Stores or replaces a gate's logo, rotating its opaque 32-hex URL token. Preserves existing `logo_mode` / `slug`
 * when omitted (`undefined`); explicit `slug: null` clears the slug.
 */
export async function upsertGateLogo(
  store: Store,
  phone: string,
  params: { mime: string; bytes: Buffer; logoMode?: LogoMode; slug?: string | null },
): Promise<GateLogoMeta> {
  const key = phoneDigits(phone);
  if (!key) throw httpError('Gate phone number required', 400);
  const hasMode = params.logoMode !== undefined;
  const hasSlug = params.slug !== undefined;
  const mode: LogoMode = hasMode ? checkLogoMode(params.logoMode) : 'with_name';
  const slug = hasSlug ? normalizeLogoSlug(params.slug) : null;
  const token = crypto.randomBytes(16).toString('hex');
  try {
    const row = await one<LogoMetaRow>(
      store,
      `INSERT INTO gate_logos (phone, token, slug, mime, bytes, logo_mode, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, now())
       ON CONFLICT (phone) DO UPDATE SET
         token = EXCLUDED.token,
         mime = EXCLUDED.mime,
         bytes = EXCLUDED.bytes,
         logo_mode = CASE WHEN $7 THEN EXCLUDED.logo_mode ELSE gate_logos.logo_mode END,
         slug = CASE WHEN $8 THEN EXCLUDED.slug ELSE gate_logos.slug END,
         updated_at = now()
       RETURNING phone, token, slug, logo_mode, updated_at`,
      [key, token, slug, params.mime, params.bytes, mode, hasMode, hasSlug],
    );
    return toLogoMeta(row!);
  } catch (err) {
    if (isPgUniqueViolation(err)) {
      throw httpError('That branding URL slug is already used by another gate', 409);
    }
    throw err;
  }
}

/** Updates `logo_mode` and/or `slug` for an existing gate logo (404 if none uploaded; 409 on slug conflict). */
export async function updateGateLogoSettings(
  store: Store,
  phone: string,
  params: { logoMode?: LogoMode; slug?: string | null },
): Promise<GateLogoMeta> {
  const key = phoneDigits(phone);
  if (!key) throw httpError('Gate phone number required', 400);
  const hasMode = params.logoMode !== undefined;
  const hasSlug = params.slug !== undefined;
  const mode: LogoMode = hasMode ? checkLogoMode(params.logoMode) : 'with_name';
  const slug = hasSlug ? normalizeLogoSlug(params.slug) : null;
  try {
    const row = await one<LogoMetaRow>(
      store,
      `UPDATE gate_logos
       SET logo_mode = CASE WHEN $2 THEN $3 ELSE logo_mode END,
           slug = CASE WHEN $4 THEN $5 ELSE slug END,
           updated_at = now()
       WHERE phone = $1
       RETURNING phone, token, slug, logo_mode, updated_at`,
      [key, hasMode, mode, hasSlug, slug],
    );
    if (!row) throw httpError('Upload a logo before changing branding settings', 404);
    return toLogoMeta(row);
  } catch (err) {
    if (isPgUniqueViolation(err)) {
      throw httpError('That branding URL slug is already used by another gate', 409);
    }
    throw err;
  }
}

/** Deletes a gate's custom logo row; returns true when a row was removed. */
export async function deleteGateLogo(store: Store, phone: string): Promise<boolean> {
  const key = phoneDigits(phone);
  if (!key) return false;
  const count = await run(store, 'DELETE FROM gate_logos WHERE phone = $1', [key]);
  return count > 0;
}
