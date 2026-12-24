/**
 * @module src/entry-codes
 *
 * Safe 4-digit (series30/series4e) and 5-digit (series1812) keypad entry code generation.
 */
import { httpError } from './errors.ts';

// Keypad-pattern codes that no generic rule catches, by code length.
const WEAK_ENTRY_CODES: Record<number, ReadonlySet<string>> = {
  4: new Set(['0001', '1000', '2000', '2580', '0852', '1999', '1230', '4321', '1357', '2468']),
  5: new Set([
    '00001',
    '10000',
    '20000',
    '12340',
    '13579',
    '24680',
    '02468',
    '97531',
    '25800',
    '02580',
    '08520',
  ]),
};

// True when every digit steps by exactly +1 or exactly -1 from the previous one.
function isSequentialRun(code: string): boolean {
  const digits = [...code].map(Number);
  const ascending = digits.every((digit, i) => i === 0 || digit === (digits[i - 1] ?? -2) + 1);
  const descending = digits.every((digit, i) => i === 0 || digit === (digits[i - 1] ?? -2) - 1);
  return ascending || descending;
}

// Repeated-digit shapes specific to 4-digit codes (abab, aabb, years 2000..2035).
function isWeakShape4(code: string): boolean {
  if (code.slice(0, 2) === code.slice(2)) return true;
  if (code[0] === code[1] && code[2] === code[3]) return true;
  const numeric = Number(code);
  return numeric >= 2000 && numeric <= 2035;
}

// Repeated-digit shapes specific to 5-digit codes (four in a row, aabbb, aaabb).
function isWeakShape5(code: string): boolean {
  const firstFourSame = code[0] === code[1] && code[1] === code[2] && code[2] === code[3];
  const lastFourSame = code[1] === code[2] && code[2] === code[3] && code[3] === code[4];
  if (firstFourSame || lastFourSame) return true;
  if (code[0] === code[1] && code[2] === code[3] && code[3] === code[4]) return true;
  return code[0] === code[1] && code[1] === code[2] && code[3] === code[4];
}

/**
 * True when an entry code of `digits` length is considered weak/predictable (wrong length, all same digit,
 * sequential run, palindrome, blocklisted keypad pattern, or a length-specific repeated shape).
 *
 * @param code - Candidate digit string.
 * @param digits - Required length (4 for series30/series4e, 5 for series1812).
 * @returns True if the code should be avoided when auto-generating.
 */
export function isWeakEntryCode(code: string, digits: number): boolean {
  if (code.length !== digits || !/^\d+$/.test(code)) return true;
  if (WEAK_ENTRY_CODES[digits]?.has(code)) return true;
  if (new Set(code).size === 1) return true;
  if (code === [...code].reverse().join('')) return true;
  if (isSequentialRun(code)) return true;
  if (digits === 4) return isWeakShape4(code);
  if (digits === 5) return isWeakShape5(code);
  return false;
}

/**
 * Generates a cryptographically random `digits`-length entry code that does not collide with `usedCodes` and
 * avoids trivial/predictable patterns. Falls back to a linear scan, then to any unused code when every safe code
 * is taken.
 *
 * @param usedCodes - Existing entry codes (and optionally directory codes) to avoid.
 * @param digits - Code length (4 for series30/series4e, 5 for series1812).
 * @returns Non-colliding entry code string of `digits` length.
 */
// Unbiased integer in [0, max) using rejection sampling over Web Crypto getRandomValues.
function randomIndex(max: number): number {
  if (max <= 0) throw new RangeError(`randomIndex requires max > 0, got ${max}`);
  const limit = Math.floor(0x1_0000_0000 / max) * max;
  const buf = new Uint32Array(1);
  while (true) {
    globalThis.crypto.getRandomValues(buf);
    const draw = buf[0] ?? 0;
    if (draw < limit) return draw % max;
  }
}

export function generateSafeEntryCode(usedCodes: Iterable<string>, digits: number): string {
  const space = 10 ** digits;
  const taken = new Set<string>();
  for (const raw of usedCodes) {
    const clean = String(raw || '').replace(/\D/g, '');
    if (clean) taken.add(clean.padStart(digits, '0'));
  }
  for (let attempt = 0; attempt < 500; attempt++) {
    const candidate = String(randomIndex(space)).padStart(digits, '0');
    if (!taken.has(candidate) && !isWeakEntryCode(candidate, digits)) return candidate;
  }
  const safeRemaining: string[] = [];
  const weakRemaining: string[] = [];
  for (let n = 0; n < space; n++) {
    const candidate = String(n).padStart(digits, '0');
    if (taken.has(candidate)) continue;
    if (isWeakEntryCode(candidate, digits)) weakRemaining.push(candidate);
    else safeRemaining.push(candidate);
  }
  if (safeRemaining.length > 0) {
    const safe = safeRemaining[randomIndex(safeRemaining.length)];
    if (safe !== undefined) return safe;
  }
  if (weakRemaining.length > 0) {
    const weak = weakRemaining[randomIndex(weakRemaining.length)];
    if (weak !== undefined) return weak;
  }
  throw httpError(`No unused ${digits}-digit entry codes remain.`, 409, 'ENTRY_CODES_EXHAUSTED');
}
