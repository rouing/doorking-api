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
