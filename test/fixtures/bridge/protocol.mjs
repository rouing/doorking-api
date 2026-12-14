import crypto from 'node:crypto';

export const BRIDGE_WS_PATH = '/api/bridge/v1';
export const MAX_TEXT_FRAME_BYTES = 4096;
export const MAX_BINARY_FRAME_BYTES = 1024;
export const MAX_UINT32 = 0xffffffff;
export const MAX_ADMIN_ID = 2147483647;
export const SERIAL_BAUD_FIXED = 19200;

export const CROCKFORD_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

export const BOARD_FOR_VARIANT = Object.freeze({
  'p4-eth': 'waveshare-esp32-p4-poe-eth',
  'p4-wifi6': 'waveshare-esp32-p4-nano-wifi6-db',
});

export const VALID_KEY_SOURCES = Object.freeze(['ecdsa_efuse', 'nvs_sw']);
export const VALID_ERROR_CODES = Object.freeze([
  'overflow',
  'serial_unavailable',
  'serial_write_timeout',
  'usb_disconnected',
  'radio_command_mode',
]);

export const CLOSE_CODE_BACKOFF_S = Object.freeze({
  1000: { minS: 1, maxS: 1 },
  1001: { minS: 2, maxS: 10 },
  1012: { minS: 2, maxS: 10 },
  1008: { minS: 60, maxS: 60 },
  1009: { minS: 60, maxS: 60 },
  1013: { minS: 60, maxS: 60 },
  4001: { minS: 300, maxS: 300 },
  4002: { minS: 30, maxS: 30 },
  4003: { minS: 3600, maxS: 3600 },
  4004: { minS: 300, maxS: 300 },
  4009: { minS: 60, maxS: 60 },
});

export const HTTP_STATUS_BACKOFF_S = Object.freeze({
  400: 300,
  403: 1800,
  404: 1800,
  429: 60,
  503: 60,
});

export function parseWssUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || rawUrl.length === 0) return null;
  if (/[\x00-\x20\x7f@?#]/.test(rawUrl)) return null;
  if (!rawUrl.startsWith('wss://')) return null;

  const rest = rawUrl.slice('wss://'.length);
  const slashIdx = rest.indexOf('/');
  if (slashIdx <= 0) return null;

  const authority = rest.slice(0, slashIdx);
  const path = rest.slice(slashIdx);
  if (path !== BRIDGE_WS_PATH) return null;

  let host = authority;
  let hasPort = false;
  const colonIdx = authority.indexOf(':');
  if (colonIdx !== -1) {
    if (authority.indexOf(':', colonIdx + 1) !== -1) return null;
    host = authority.slice(0, colonIdx);
    const portStr = authority.slice(colonIdx + 1);
    if (portStr !== '443') return null;
    hasPort = true;
  }

  const lowerHost = host.toLowerCase();
  const signedHost = lowerHost.replace(/\.+$/, '');
  if (signedHost.length === 0 || lowerHost.length >= 128) return null;

  return {
    host: lowerHost,
    signedHost,
    port: 443,
    hasPort,
    path: BRIDGE_WS_PATH,
  };
}

export function isValidWssUrl(rawUrl) {
  return parseWssUrl(rawUrl) !== null;
}

export function getSignedHost(rawUrl) {
  const parsed = parseWssUrl(rawUrl);
  return parsed ? parsed.signedHost : null;
}

export function deviceIdFromSpkiDer(spkiDer) {
  const hash = crypto.createHash('sha256').update(spkiDer).digest();
  return hash.subarray(0, 8).toString('hex');
}

export function formatDeviceIdDisplay(deviceId) {
  if (typeof deviceId !== 'string' || !/^[0-9a-f]{16}$/.test(deviceId)) {
    throw new Error('Invalid deviceId');
  }
  return `${deviceId.slice(0, 4)}-${deviceId.slice(4, 8)}-${deviceId.slice(8, 12)}-${deviceId.slice(12, 16)}`;
}

export function generateDeviceKeyPair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', {
    namedCurve: 'prime256v1',
  });
  const spkiDer = publicKey.export({ format: 'der', type: 'spki' });
  const deviceId = deviceIdFromSpkiDer(spkiDer);
  return {
    publicKey,
    privateKey,
    spkiDer,
    publicKeySpkiBase64: spkiDer.toString('base64'),
    deviceId,
  };
}

export function buildAuthSigningInput(host, deviceId, nonce) {
  return `dks-bridge-auth-v1\n${host}\n${deviceId}\n${nonce}`;
}

export function signAuthPayload({ privateKey, host, deviceId, nonce }) {
  const input = buildAuthSigningInput(host, deviceId, nonce);
  const sig = crypto.sign('sha256', Buffer.from(input, 'utf8'), privateKey);
  return sig.toString('base64');
}

export function verifyAuthSignature({
  publicKeySpkiBase64,
  host,
  deviceId,
  nonce,
  signatureBase64,
}) {
  if (
    typeof publicKeySpkiBase64 !== 'string' ||
    typeof host !== 'string' ||
    typeof deviceId !== 'string' ||
    typeof nonce !== 'string' ||
    typeof signatureBase64 !== 'string'
  ) {
    return false;
  }

  let spkiDer;
  let sigDer;
  try {
    spkiDer = Buffer.from(publicKeySpkiBase64, 'base64');
    sigDer = Buffer.from(signatureBase64, 'base64');
  } catch {
    return false;
  }

  if (spkiDer.length !== 91) return false;
  if (deviceIdFromSpkiDer(spkiDer) !== deviceId) return false;

  try {
    const pubKey = crypto.createPublicKey({
      key: spkiDer,
      format: 'der',
      type: 'spki',
    });
    if (pubKey.asymmetricKeyType !== 'ec') return false;
    const input = buildAuthSigningInput(host, deviceId, nonce);
    return crypto.verify('sha256', Buffer.from(input, 'utf8'), pubKey, sigDer);
  } catch {
    return false;
  }
}

export function encodeClaimCode(bytes5) {
  if (!bytes5 || bytes5.length !== 5) {
    throw new Error('Claim code requires exactly 5 bytes (40 bits)');
  }
  let val = 0n;
  for (let i = 0; i < 5; i += 1) {
    val = (val << 8n) | BigInt(bytes5[i]);
  }
  let chars = '';
  for (let i = 7; i >= 0; i -= 1) {
    const idx = Number((val >> BigInt(i * 5)) & 31n);
    chars += CROCKFORD_ALPHABET[idx];
  }
  return `${chars.slice(0, 4)}-${chars.slice(4, 8)}`;
}

export function generateClaimCode() {
  return encodeClaimCode(crypto.randomBytes(5));
}

export function isValidClaimCode(code) {
  return (
    typeof code === 'string' &&
    /^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/.test(code)
  );
}

export function computeClaimCodeHash(deviceId, claimCode) {
  if (typeof deviceId !== 'string' || !/^[0-9a-f]{16}$/.test(deviceId)) {
    throw new Error('Invalid deviceId');
  }
  if (typeof claimCode !== 'string') {
    throw new Error('Invalid claimCode');
  }
  const input = `dks-claim-v1\n${deviceId}\n${claimCode}`;
  return crypto.createHash('sha256').update(input, 'utf8').digest('hex');
}

export function isValidSessionId(id) {
  return Number.isInteger(id) && id >= 1 && id <= MAX_UINT32;
}

export function isValidUint32(n) {
  return Number.isInteger(n) && n >= 0 && n <= MAX_UINT32;
}

export function buildHello({
  firmware = '0.1.0-sim',
  boardVariant = 'p4-eth',
  chipRev = '3.0',
  keySource = 'nvs_sw',
  link = 'ethernet',
  serialReady = true,
  linked = false,
  localUserGen = 0,
  claimCodeHash,
  features = ['local_setup_page', 'admin'],
}) {
  const board = BOARD_FOR_VARIANT[boardVariant];
  if (!board) {
    throw new Error(`Unknown boardVariant: ${boardVariant}`);
  }
  const msg = {
    type: 'hello',
    protocol: 1,
    firmware,
    board,
    boardVariant,
    chipRev,
    keySource,
    link,
    serialReady,
    serialBaud: SERIAL_BAUD_FIXED,
    linked,
    localUserGen,
    features,
  };
  if (!linked && claimCodeHash) {
    msg.claimCodeHash = claimCodeHash;
  }
  return msg;
}

export function validateHello(msg) {
  if (!msg || typeof msg !== 'object') return false;
  if (msg.type !== 'hello' || msg.protocol !== 1) return false;
  if (typeof msg.firmware !== 'string' || msg.firmware.length === 0 || msg.firmware.length > 64) {
    return false;
  }
  if (!Object.hasOwn(BOARD_FOR_VARIANT, msg.boardVariant)) return false;
  if (msg.board !== BOARD_FOR_VARIANT[msg.boardVariant]) return false;
  if (
    typeof msg.chipRev !== 'string' ||
    msg.chipRev.length === 0 ||
    msg.chipRev.length > 16 ||
    !/^[\x20-\x7e]+$/.test(msg.chipRev)
  ) {
    return false;
  }
  if (!VALID_KEY_SOURCES.includes(msg.keySource)) return false;
  if (msg.link !== 'ethernet' && msg.link !== 'wifi') return false;
  if (typeof msg.serialReady !== 'boolean') return false;
  if (msg.serialBaud !== SERIAL_BAUD_FIXED) return false;
  if (typeof msg.linked !== 'boolean') return false;
  if (!isValidUint32(msg.localUserGen)) return false;
  if (!Array.isArray(msg.features) || !msg.features.every((f) => typeof f === 'string')) {
    return false;
  }
  if (msg.boardVariant === 'p4-eth') {
    if (msg.link !== 'ethernet') return false;
    if (msg.features.includes('wifi') || msg.features.includes('ble')) return false;
  }
  if (msg.linked) {
    if (msg.claimCodeHash !== undefined) return false;
  } else if (msg.claimCodeHash !== undefined) {
    if (typeof msg.claimCodeHash !== 'string' || !/^[0-9a-f]{64}$/.test(msg.claimCodeHash)) {
      return false;
    }
  }
  return true;
}

export function buildSessionOpen(id) {
  if (!isValidSessionId(id)) throw new Error('Invalid uint32 session id');
  return { type: 'session', state: 'open', id };
}

export function buildSessionClose(id) {
  if (!isValidSessionId(id)) throw new Error('Invalid uint32 session id');
  return { type: 'session', state: 'closed', id };
}

export function validateSessionMsg(msg) {
  if (!msg || typeof msg !== 'object') return false;
  if (msg.type !== 'session') return false;
  if (msg.state !== 'open' && msg.state !== 'closed') return false;
  return isValidSessionId(msg.id);
}

export function buildSessionAck(id, state, reason) {
  if (!isValidSessionId(id)) throw new Error('Invalid uint32 session id');
  const msg = { type: 'session_ack', id, state };
  if (reason) msg.reason = reason;
  return msg;
}

export function validateSessionAck(msg) {
  if (!msg || typeof msg !== 'object') return false;
  if (msg.type !== 'session_ack') return false;
  if (!isValidSessionId(msg.id)) return false;
  return msg.state === 'open' || msg.state === 'closed' || msg.state === 'busy';
}

export function buildCredit(id, written) {
  if (!isValidSessionId(id)) throw new Error('Invalid uint32 session id');
  if (!Number.isInteger(written) || written < 0) throw new Error('Invalid written count');
  return { type: 'credit', id, written };
}

export function validateCredit(msg) {
  if (!msg || typeof msg !== 'object') return false;
  if (msg.type !== 'credit') return false;
  if (!isValidSessionId(msg.id)) return false;
  return Number.isInteger(msg.written) && msg.written >= 0;
}

export function buildStatus({
  serialReady = true,
  link = 'ethernet',
  wifiRssi,
  uptimeS = 0,
  rxBytes = 0,
  txBytes = 0,
  dropped = 0,
  radio = 'ok',
  linked = false,
  localUserGen = 0,
}) {
  const msg = {
    type: 'status',
    serialReady,
    link,
    uptimeS,
    rxBytes,
    txBytes,
    dropped,
    serialBaud: SERIAL_BAUD_FIXED,
    radio,
    linked,
    localUserGen,
  };
  if (link === 'wifi' && typeof wifiRssi === 'number') {
    msg.wifiRssi = wifiRssi;
  }
  return msg;
}

export function buildError(code) {
  if (!VALID_ERROR_CODES.includes(code)) {
    throw new Error(`Invalid error code: ${code}`);
  }
  return { type: 'error', code };
}

export function buildCloseFramePayload(code, reason = '') {
  const reasonBuf = Buffer.from(reason, 'utf8');
  const buf = Buffer.allocUnsafe(2 + reasonBuf.length);
  buf.writeUInt16BE(code, 0);
  reasonBuf.copy(buf, 2);
  return buf;
}

export function shouldPersistBackoff(seconds) {
  return seconds >= 1800;
}

export function getCloseBackoffRange(code) {
  return CLOSE_CODE_BACKOFF_S[code] ?? null;
}

export function getCloseBackoffSeconds(code, expBackoffS = 1) {
  const entry = CLOSE_CODE_BACKOFF_S[code];
  if (entry) {
    if (entry.minS === entry.maxS) return entry.minS;
    return Math.floor((entry.minS + entry.maxS) / 2);
  }
  return Math.min(60, Math.max(1, expBackoffS));
}

export function getHttpBackoffSeconds(status, expBackoffS = 1) {
  if (status >= 300 && status <= 399) return 1800;
  if (Object.hasOwn(HTTP_STATUS_BACKOFF_S, status)) {
    return HTTP_STATUS_BACKOFF_S[status];
  }
  return Math.min(60, Math.max(1, expBackoffS));
}

export const ADMIN_NO_SESSION_OPS = new Set([
  'config_set',
  'radio_at',
  'radio_recover',
  'restart',
  'ota_start',
]);

export const ADMIN_ERROR_CODES = Object.freeze([
  'not_registered',
  'busy',
  'session_open',
  'unknown_op',
  'invalid_request',
  'invalid_field',
  'radio_profile_unverified',
  'radio_command_rejected',
  'radio_no_entry_reply',
  'radio_no_reply',
  'radio_line_busy',
  'radio_update_mode',
  'serial_unavailable',
  'usb_disconnected',
  'save_failed',
  'internal_error',
]);

export function isValidAdminId(id) {
  return Number.isInteger(id) && id >= 1 && id <= MAX_ADMIN_ID;
}

export function isValidHostname(hostname) {
  return (
    typeof hostname === 'string' &&
    hostname.length >= 1 &&
    hostname.length <= 32 &&
    /^[a-z0-9-]+$/.test(hostname) &&
    !hostname.startsWith('-') &&
    !hostname.endsWith('-')
  );
}

export function isValidIpv4(ip) {
  return (
    typeof ip === 'string' &&
    /^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/.test(ip)
  );
}

const AT_QUERY_NAMES = new Set([
  'SF',
  'BW',
  'CR',
  'PWR',
  'NETID',
  'LBT',
  'MODE',
  'TXCH',
  'RXCH',
  'RSSI',
  'ADDR',
  'KEY',
  'COMM',
  'BAUD',
]);

export function isValidAtCommand(rawCmd) {
  if (typeof rawCmd !== 'string') return false;
  if (/[\r\n]/.test(rawCmd)) return false;
  const cmd = rawCmd.trim().toUpperCase();
  if (cmd.length === 0 || cmd.length > 48) return false;
  if (!/^[A-Z0-9+=?",]+$/.test(cmd)) return false;
  if (cmd === 'AT+VER' || cmd === 'AT+HELP') return true;

  const queryMatch = /^AT\+([A-Z]+)\?$/.exec(cmd);
  if (queryMatch) {
    return AT_QUERY_NAMES.has(queryMatch[1]);
  }

  const setMatch = /^AT\+([A-Z]+)=(.+)$/.exec(cmd);
  if (!setMatch) return false;
  const [, name, val] = setMatch;

  if (name === 'COMM') return val === '"8N1"';
  if (!/^\d+$/.test(val)) return false;
  const num = Number(val);
  switch (name) {
    case 'SF':
      return num >= 7 && num <= 12;
    case 'BW':
      return num >= 0 && num <= 2;
    case 'CR':
      return num >= 1 && num <= 4;
    case 'PWR':
      return num >= 10 && num <= 22;
    case 'NETID':
    case 'ADDR':
    case 'KEY':
      return num >= 0 && num <= 65535;
    case 'LBT':
      return num >= 0 && num <= 1;
    case 'MODE':
      return num === 1;
    case 'TXCH':
    case 'RXCH':
      return num >= 0 && num <= 80;
    case 'RSSI':
      return num === 0;
    default:
      return false;
  }
}

export function buildAdminRequest(id, op, fields = {}) {
  if (!isValidAdminId(id)) {
    throw new Error(`Invalid admin id: ${id}`);
  }
  if (typeof op !== 'string' || op.length === 0) {
    throw new Error(`Invalid admin op: ${op}`);
  }
  return { type: 'admin', id, op, ...fields };
}

export function validateAdminRequest(msg) {
  if (!msg || typeof msg !== 'object') return false;
  if (msg.type !== 'admin') return false;
  if (!isValidAdminId(msg.id)) return false;
  return typeof msg.op === 'string' && msg.op.length > 0;
}

export function validateAdminResult(msg) {
  if (!msg || typeof msg !== 'object') return false;
  if (msg.type !== 'admin_result') return false;
  if (!isValidAdminId(msg.id)) return false;
  if (typeof msg.ok !== 'boolean') return false;
  if (!msg.ok && (typeof msg.error !== 'string' || msg.error.length === 0)) {
    return false;
  }
  return true;
}
