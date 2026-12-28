// Pure Alexa Smart Home endpoint ID, friendly name, and relay grant helpers.
// Zero imports from api/web/**.
import { createHmac, hkdfSync } from 'node:crypto';

const ENDPOINT_ID_INFO = 'alexa-endpoint-v1';
const ENDPOINT_ID_PREFIX = 'dk_';
const ENDPOINT_ID_HEX_LENGTH = 24;
const PHONE_DIGIT_THRESHOLD = 7;

export const MAX_ALEXA_FRIENDLY_NAME_LENGTH = 256;

const LETTER_OR_NON_LETTER_RE = /\p{L}+|\P{L}+/gu;
const ASCII_DIGIT_RE = /[0-9]/g;
const DISALLOWED_NAME_CHARS_RE = /[^\p{L}0-9]+/gu;

export function deriveAlexaEndpointId(
  key: Buffer | Uint8Array | string,
  username: string,
  phoneNumber: string,
  relay: number,
): string {
  const keyLen = typeof key === 'string' ? key.length : key.byteLength;
  if (keyLen === 0) {
    throw new RangeError('key must be non-empty');
  }
  if (username.length === 0) {
    throw new RangeError('username must be a non-empty string');
  }
  if (phoneNumber.length === 0) {
    throw new RangeError('phoneNumber must be a non-empty string');
  }
  if (!Number.isInteger(relay) || relay < 0) {
    throw new RangeError('relay must be a non-negative integer');
  }

  const subkey = Buffer.from(hkdfSync('sha256', key, Buffer.alloc(0), ENDPOINT_ID_INFO, 32));
  const hex24 = createHmac('sha256', subkey)
    .update(`${username}\0${phoneNumber}\0${relay}`, 'utf8')
    .digest('hex')
    .slice(0, ENDPOINT_ID_HEX_LENGTH);

  return `${ENDPOINT_ID_PREFIX}${hex24}`;
}

export function stripPhoneLikeDigits(input: string): string {
  const segments = input.match(LETTER_OR_NON_LETTER_RE);
  if (!segments) return '';

  return segments
    .map((segment) => {
      if (/\p{L}/u.test(segment)) return segment;
      const digits = segment.match(ASCII_DIGIT_RE);
      if (digits && digits.length >= PHONE_DIGIT_THRESHOLD) {
        return segment.replace(ASCII_DIGIT_RE, ' ');
      }
      return segment;
    })
    .join('');
}

function cleanFriendlyName(raw: string): string {
  return stripPhoneLikeDigits(raw).replace(DISALLOWED_NAME_CHARS_RE, ' ').trim();
}

function truncateFriendlyName(name: string): string {
  if (name.length <= MAX_ALEXA_FRIENDLY_NAME_LENGTH) return name;
  return name.slice(0, MAX_ALEXA_FRIENDLY_NAME_LENGTH).trimEnd();
}

export function sanitizeAlexaFriendlyName(rawName: string | null | undefined, relay = 0): string {
  const cleaned = cleanFriendlyName(rawName ?? '');
  if (cleaned.length > 0) return truncateFriendlyName(cleaned);
  return relay === 0 ? 'Community Gate' : `Entrance ${relay + 1}`;
}

export function buildAlexaFriendlyName(
  gateName: string | null | undefined,
  relayLabel: string | null | undefined,
  relay: number,
  relayCount: number,
): string {
  const cleanGate = cleanFriendlyName(gateName ?? '');
  const cleanRelay = cleanFriendlyName(relayLabel ?? '');

  if (cleanRelay.length > 0) {
    if (
      cleanGate.length > 0 &&
      relayCount > 1 &&
      !cleanRelay.toLowerCase().includes(cleanGate.toLowerCase())
    ) {
      const combined = cleanFriendlyName(`${cleanGate} ${cleanRelay}`);
      return combined.length > 0
        ? truncateFriendlyName(combined)
        : relay === 0
          ? 'Community Gate'
          : `Entrance ${relay + 1}`;
    }
    return truncateFriendlyName(cleanRelay);
  }

  if (cleanGate.length > 0) {
    return relay === 0 && relayCount <= 1
      ? truncateFriendlyName(cleanGate)
      : truncateFriendlyName(`${cleanGate} Entrance ${relay + 1}`);
  }

  return relay === 0 ? 'Community Gate' : `Entrance ${relay + 1}`;
}
