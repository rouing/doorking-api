/**
 * @module src/text
 *
 * Pure string validation and normalization helpers with no database or Node imports.
 */
import { httpError } from './errors.ts';

export const toText = (value: unknown): string =>
  typeof value === 'string'
    ? value
    : typeof value === 'number' && Number.isFinite(value)
      ? String(value)
      : typeof value === 'boolean' || typeof value === 'bigint'
        ? String(value)
        : '';

/**
 * Extracts text from an untrusted request-body scalar, rejecting objects, arrays, and non-finite numbers with HTTP 400.
 *
 * @param value - Untrusted input value.
 * @param field - Field name for the 400 error message.
 * @returns Normalized string (`''` for `undefined`/`null`).
 * @throws HTTP 400 error when `value` is not a scalar or is a non-finite number.
 */
export function bodyText(value: unknown, field = 'field'): string {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number') {
    if (Number.isFinite(value)) return String(value);
    throw httpError(`${field} must be text`, 400);
  }
  if (typeof value === 'boolean' || typeof value === 'bigint') return String(value);
  throw httpError(`${field} must be text`, 400);
}

export interface IntBounds {
  min?: number;
  max?: number;
  allowed?: readonly number[];
  message?: string;
}

const CANONICAL_INT_RE = /^-?\d+$/;
const NON_NEG_INT_RE = /^\d+$/;

function checkIntBounds(value: number, field: string, opts?: IntBounds): number {
  if (!Number.isSafeInteger(value)) {
    throw httpError(opts?.message ?? `${field} must be a whole number`, 400);
  }
  if (opts?.allowed && !opts.allowed.includes(value)) {
    throw httpError(opts.message ?? `${field} must be one of ${opts.allowed.join(', ')}`, 400);
  }
  if (opts?.min !== undefined && value < opts.min) {
    throw httpError(
      opts.message ??
        (opts.max !== undefined
          ? `${field} must be a whole number from ${opts.min} to ${opts.max}`
          : `${field} must be at least ${opts.min}`),
      400,
    );
  }
  if (opts?.max !== undefined && value > opts.max) {
    throw httpError(
      opts.message ??
        (opts.min !== undefined
          ? `${field} must be a whole number from ${opts.min} to ${opts.max}`
          : `${field} must be at most ${opts.max}`),
      400,
    );
  }
  return value;
}

/**
 * Validates a required JSON request-body integer, rejecting strings, booleans, arrays, objects, and non-integers with HTTP 400.
 *
 * @param value - Untrusted input value.
 * @param field - Field name for the 400 error message.
 * @param [opts] - Optional range, allowlist, or custom error message.
 * @returns Validated safe integer.
 * @throws HTTP 400 error when `value` is not a safe integer within bounds.
 */
export function bodyInt(value: unknown, field: string, opts?: IntBounds): number {
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw httpError(opts?.message ?? `${field} must be a whole number`, 400);
  }
  return checkIntBounds(value, field, opts);
}

/**
 * Validates an optional JSON request-body integer, returning `fallback` only when `value` is `undefined` or `null`.
 *
 * @param value - Untrusted input value.
 * @param field - Field name for the 400 error message.
 * @param fallback - Default value when absent (`undefined` or `null`).
 * @param [opts] - Optional range, allowlist, or custom error message.
 * @returns Validated safe integer or `fallback`.
 * @throws HTTP 400 error when `value` is present and not a safe integer within bounds.
 */
export function optionalBodyInt(
  value: unknown,
  field: string,
  fallback: number,
  opts?: IntBounds,
): number {
  if (value === undefined || value === null) return fallback;
  return bodyInt(value, field, opts);
}

/**
 * Validates an optional query-string integer parameter using canonical integer syntax (`/^-?\d+$/`).
 * Accepts `undefined` or `''` as absent (returning `opts.fallback`).
 *
 * @param value - Raw query parameter value.
 * @param field - Parameter name for the 400 error message.
 * @param opts - Fallback value and optional bounds / custom message.
 * @returns Validated safe integer, `opts.fallback`, or `undefined`.
 * @throws HTTP 400 error when present and malformed or out of bounds.
 */
export function queryInt(
  value: unknown,
  field: string,
  opts: IntBounds & { fallback: number },
): number;
export function queryInt(
  value: unknown,
  field: string,
  opts?: IntBounds & { fallback?: number },
): number | undefined;
export function queryInt(
  value: unknown,
  field: string,
  opts: IntBounds & { fallback?: number } = {},
): number | undefined {
  if (value === undefined || value === '') return opts.fallback;
  if (typeof value !== 'string') {
    throw httpError(opts.message ?? `${field} must be a whole number`, 400);
  }
  const trimmed = value.trim();
  if (!CANONICAL_INT_RE.test(trimmed)) {
    throw httpError(opts.message ?? `${field} must be a whole number`, 400);
  }
  return checkIntBounds(Number(trimmed), field, opts);
}

/**
 * Validates a required path integer parameter using canonical integer syntax (`/^\d+$/`, or `/^-?\d+$/` when `min < 0`).
 *
 * @param value - Raw path parameter value.
 * @param field - Parameter name for the 400 error message.
 * @param [opts] - Optional range, allowlist, or custom error message.
 * @returns Validated safe integer.
 * @throws HTTP 400 error when malformed or out of bounds.
 */
export function paramInt(value: unknown, field: string, opts?: IntBounds): number {
  if (typeof value !== 'string') {
    throw httpError(opts?.message ?? `${field} must be a whole number`, 400);
  }
  const trimmed = value.trim();
  const re = opts?.min !== undefined && opts.min < 0 ? CANONICAL_INT_RE : NON_NEG_INT_RE;
  if (!re.test(trimmed)) {
    throw httpError(opts?.message ?? `${field} must be a whole number`, 400);
  }
  return checkIntBounds(Number(trimmed), field, opts);
}

/**
 * Canonical account username / email key (trimmed, lowercased).
 *
 * @param user - Raw username or email value.
 * @returns Normalized string key.
 */
export const userKey = (user: unknown): string => toText(user).trim().toLowerCase();

/**
 * Validates and normalizes an email address (empty string is returned as-is).
 *
 * @param email - Email address.
 * @returns Normalized email string.
 * @throws HTTP 400 error when non-empty and malformed.
 */
export function checkEmail(email: unknown): string {
  const name = userKey(email);
  if (name && (name.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(name))) {
    throw httpError("That email address doesn't look right");
  }
  return name;
}

/**
 * The notes key of a directory code: "0701" and "701" share a note.
 *
 * @param code - Directory code, HTTP status code, or verification code.
 * @returns Normalized digit key string.
 */
export const noteKey = (code: unknown): string =>
  toText(code)
    .replace(/\D/g, '')
    .replace(/^0+(?=\d)/, '');

export const isValidDnsLabel = (label: string): boolean =>
  /^[a-z0-9-]{1,63}$/.test(label) && !label.startsWith('-') && !label.endsWith('-');
