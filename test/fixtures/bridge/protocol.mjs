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
  'p4-nano': 'waveshare-esp32-p4-nano',
});

export const VALID_BOARD_VARIANTS = Object.freeze(Object.keys(BOARD_FOR_VARIANT));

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

export function parseBridgeHost(authority) {
  if (typeof authority !== 'string') return null;
  const hasPort = authority.endsWith(':443');
  const host = hasPort ? authority.slice(0, -4) : authority;
  if (host.length === 0 || host.length > 127 || /[^A-Za-z0-9.-]/.test(host)) return null;

  const lowerHost = host.toLowerCase();
  const signedHost = lowerHost.endsWith('.') ? lowerHost.slice(0, -1) : lowerHost;
  if (!/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(signedHost) || signedHost.includes('..'))
    return null;
  return {
    host: lowerHost,
    signedHost,
    port: 443,
    hasPort,
  };
}

export function parseWssUrl(rawUrl) {
  if (
    typeof rawUrl !== 'string' ||
    !rawUrl.startsWith('wss://') ||
    !rawUrl.endsWith(BRIDGE_WS_PATH)
  )
    return null;
  const parsed = parseBridgeHost(rawUrl.slice('wss://'.length, -BRIDGE_WS_PATH.length));
  return parsed ? { ...parsed, path: BRIDGE_WS_PATH } : null;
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
  return typeof code === 'string' && /^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/.test(code);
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
  firmware = '1.8.0-sim',
  boardVariant = 'p4-eth',
  chipRev = '3.0',
  keySource = 'nvs_sw',
  link = 'ethernet',
  serialReady = true,
  linked = false,
  localUserGen = 0,
  claimCodeHash,
  features = ['local_setup_page', 'admin', 'local_auth', 'console_auth', 'ota', 'serverHost'],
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
  'invalid_sec2_params',
  'ota_in_progress',
  'ota_invalid_release',
  'ota_variant_mismatch',
  'ota_redirect_refused',
  'ota_download_failed',
  'ota_sha256_mismatch',
  'ota_verify_failed',
  'ota_rollback_pending',
  'ota_not_active',
]);

export const OTA_IMAGE_HEADER_BYTES = 288;
export const OTA_APP_DESC_OFFSET = 32;
export const OTA_APP_DESC_MAGIC = 0xabcd5432;
export const OTA_PROJECT_NAME_OFFSET = 80;
export const OTA_MAX_IMAGE_BYTES = 4 * 1024 * 1024;

export function isValidOtaReleaseId(id) {
  return typeof id === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(id);
}

export function isValidSha256Hex(hex) {
  return typeof hex === 'string' && /^[0-9a-f]{64}$/.test(hex);
}

export function isValidPqSig(pqSig) {
  if (pqSig === undefined || pqSig === null) return true;
  if (typeof pqSig !== 'object' || Array.isArray(pqSig)) return false;
  return (
    typeof pqSig.alg === 'string' &&
    pqSig.alg.length > 0 &&
    typeof pqSig.keyId === 'string' &&
    pqSig.keyId.length > 0 &&
    typeof pqSig.sigB64 === 'string' &&
    pqSig.sigB64.length > 0
  );
}

export function buildSimOtaImage({
  boardVariant = 'p4-eth',
  version = '1.10.0',
  payloadSize = 4096,
  corruptMagic = false,
  projectNameOverride = null,
} = {}) {
  const totalSize = Math.max(OTA_IMAGE_HEADER_BYTES, payloadSize);
  const buf = Buffer.alloc(totalSize, 0xff);
  buf[0] = 0xe9; // ESP_IMAGE_HEADER_MAGIC
  buf.writeUInt32LE(corruptMagic ? 0xdeadbeef : OTA_APP_DESC_MAGIC, OTA_APP_DESC_OFFSET);
  Buffer.from(version.slice(0, 31), 'utf8').copy(buf, 48);
  buf[48 + Math.min(31, version.length)] = 0;
  const projectName = projectNameOverride ?? `dks-bridge-${boardVariant}`;
  Buffer.from(projectName.slice(0, 31), 'utf8').copy(buf, OTA_PROJECT_NAME_OFFSET);
  buf[OTA_PROJECT_NAME_OFFSET + Math.min(31, projectName.length)] = 0;
  for (let i = OTA_IMAGE_HEADER_BYTES; i < totalSize; i += 1) {
    buf[i] = i & 0xff;
  }
  return buf;
}

export function checkSimOtaAppDesc(buf, expectedBoardVariant) {
  if (!Buffer.isBuffer(buf) || buf.length < OTA_IMAGE_HEADER_BYTES) {
    return { ok: false, error: 'need_more' };
  }
  const magic = buf.readUInt32LE(OTA_APP_DESC_OFFSET);
  if (magic !== OTA_APP_DESC_MAGIC) {
    return { ok: false, error: 'ota_verify_failed' };
  }
  const nameSlice = buf.subarray(OTA_PROJECT_NAME_OFFSET, OTA_PROJECT_NAME_OFFSET + 32);
  const nulIdx = nameSlice.indexOf(0);
  const projectName = (nulIdx === -1 ? nameSlice : nameSlice.subarray(0, nulIdx)).toString('utf8');
  if (projectName !== `dks-bridge-${expectedBoardVariant}`) {
    return { ok: false, error: 'ota_variant_mismatch', projectName };
  }
  return { ok: true, projectName };
}

export function validateOtaProgress(msg) {
  if (!msg || typeof msg !== 'object') return false;
  if (msg.type !== 'ota_progress') return false;
  if (!isValidOtaReleaseId(msg.releaseId)) return false;
  if (!Number.isInteger(msg.bytesWritten) || msg.bytesWritten < 0) return false;
  if (!Number.isInteger(msg.totalBytes) || msg.totalBytes <= 0) return false;
  if (!Number.isInteger(msg.percent) || msg.percent < 0 || msg.percent > 100) return false;
  return true;
}

export function validateOtaResult(msg) {
  if (!msg || typeof msg !== 'object') return false;
  if (msg.type !== 'ota_result') return false;
  if (!isValidOtaReleaseId(msg.releaseId)) return false;
  if (typeof msg.ok !== 'boolean') return false;
  if (!msg.ok && (typeof msg.error !== 'string' || msg.error.length === 0)) return false;
  return true;
}

export const SEC2_MIN_CMD_CIPHERTEXT_BYTES = 17;
export const SEC2_IDLE_TIMEOUT_S = 300;
export const SEC2_MAX_FAILURES = 5;
export const SEC2_LOCKOUT_S = 60;
export const BLE_CHAN_SEC2_SESSION = 0x01;
export const BLE_CHAN_SEC2_CMD = 0x02;
export const BLE_MAX_FRAME_BYTES = 2048;

export function isValidPrintableAscii(str, minLen, maxLen) {
  return (
    typeof str === 'string' &&
    str.length >= minLen &&
    str.length <= maxLen &&
    /^[\x20-\x7e]+$/.test(str)
  );
}

export function decodeStrictBase64(str) {
  if (typeof str !== 'string' || str.length === 0 || str.length % 4 !== 0) {
    return null;
  }
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(str)) {
    return null;
  }
  const buf = Buffer.from(str, 'base64');
  if (buf.toString('base64') !== str) {
    return null;
  }
  return buf;
}

export function sec2BackoffSeconds(failures) {
  if (!Number.isInteger(failures) || failures <= 0) return 0;
  if (failures >= SEC2_MAX_FAILURES) return SEC2_LOCKOUT_S;
  return Math.min(30, 1 << (failures - 1));
}

export function encodeBleSec2Frame(channel, payload) {
  const buf = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  if (channel !== BLE_CHAN_SEC2_SESSION && channel !== BLE_CHAN_SEC2_CMD) {
    throw new Error(`Invalid BLE Sec2 channel: ${channel}`);
  }
  if (3 + buf.length > BLE_MAX_FRAME_BYTES) {
    throw new Error('BLE Sec2 frame exceeds BLE_MAX_FRAME_BYTES');
  }
  const out = Buffer.allocUnsafe(3 + buf.length);
  out[0] = channel;
  out.writeUInt16BE(buf.length, 1);
  buf.copy(out, 3);
  return out;
}

export function decodeBleSec2Frame(frame) {
  const buf = Buffer.isBuffer(frame) ? frame : Buffer.from(frame);
  if (buf.length < 3 || buf.length > BLE_MAX_FRAME_BYTES) return null;
  const channel = buf[0];
  if (channel !== BLE_CHAN_SEC2_SESSION && channel !== BLE_CHAN_SEC2_CMD) return null;
  const len = buf.readUInt16BE(1);
  if (buf.length !== 3 + len) return null;
  return { channel, payload: buf.subarray(3) };
}

// RFC 5054 / ESP-IDF ESP_NG_3072 safe prime (384 bytes) and generator (g = 5)
export const SRP_N_3072_HEX =
  'FFFFFFFFFFFFFFFFC90FDAA22168C234C4C6628B80DC1CD129024E088A67CC74' +
  '020BBEA63B139B22514A08798E3404DDEF9519B3CD3A431B302B0A6DF25F1437' +
  '4FE1356D6D51C245E485B576625E7EC6F44C42E9A637ED6B0BFF5CB6F406B7ED' +
  'EE386BFB5A899FA5AE9F24117C4B1FE649286651ECE45B3DC2007CB8A163BF05' +
  '98DA48361C55D39A69163FA8FD24CF5F83655D23DCA3AD961C62F356208552BB' +
  '9ED529077096966D670C354E4ABC9804F1746C08CA18217C32905E462E36CE3B' +
  'E39E772C180E86039B2783A2EC07A28FB5C55DF06F4C52C9DE2BCBF695581718' +
  '3995497CEA956AE515D2261898FA051015728E5A8AAAC42DAD33170D04507A33' +
  'A85521ABDF1CBA64ECFB850458DBEF0A8AEA71575D060C7DB3970F85A6E1E4C7' +
  'ABF5AE8CDB0933D71E8C94E04A25619DCEE3D2261AD2EE6BF12FFA06D98A0864' +
  'D87602733EC86A64521F2B18177B200CBBE117577A615D6C770988C0BAD946E2' +
  '08E24FA074E5AB3143DB5BFCE0FD108E4B82D120A93AD2CAFFFFFFFFFFFFFFFF';

export const SRP_N_3072 = BigInt(`0x${SRP_N_3072_HEX}`);
export const SRP_G_3072 = 5n;
const SRP_LEN = 384;

function bigIntToFixedBuf(n, len = SRP_LEN) {
  let hex = n.toString(16);
  if (hex.length % 2 !== 0) hex = `0${hex}`;
  const raw = Buffer.from(hex, 'hex');
  if (raw.length > len) {
    return raw.subarray(raw.length - len);
  }
  if (raw.length === len) return raw;
  const out = Buffer.alloc(len);
  raw.copy(out, len - raw.length);
  return out;
}

function bufToBigInt(buf) {
  if (buf.length === 0) return 0n;
  return BigInt(`0x${buf.toString('hex')}`);
}

function modPow(base, exp, mod) {
  let res = 1n;
  let b = ((base % mod) + mod) % mod;
  let e = exp;
  while (e > 0n) {
    if (e & 1n) res = (res * b) % mod;
    e >>= 1n;
    b = (b * b) % mod;
  }
  return res;
}

function sha512(...parts) {
  const h = crypto.createHash('sha512');
  for (const p of parts) {
    h.update(typeof p === 'string' ? Buffer.from(p, 'utf8') : p);
  }
  return h.digest();
}

function srpComputeK() {
  return bufToBigInt(sha512(bigIntToFixedBuf(SRP_N_3072), bigIntToFixedBuf(SRP_G_3072)));
}

function srpComputeX(salt, username, password) {
  const inner = sha512(`${username}:${password}`);
  return bufToBigInt(sha512(salt, inner));
}

export function srpComputeVerifier(username, password, salt) {
  const x = srpComputeX(salt, username, password);
  const v = modPow(SRP_G_3072, x, SRP_N_3072);
  return bigIntToFixedBuf(v, SRP_LEN);
}

export function srpServerStart({ username, salt, verifier }) {
  const v = bufToBigInt(verifier);
  const b = bufToBigInt(crypto.randomBytes(32)) % SRP_N_3072;
  const k = srpComputeK();
  const B = (k * v + modPow(SRP_G_3072, b, SRP_N_3072)) % SRP_N_3072;
  return {
    username,
    salt,
    v,
    b,
    B,
    BBuf: bigIntToFixedBuf(B, SRP_LEN),
  };
}

export function srpClientStep1({ username, password, salt, ABuf, BBuf, a }) {
  const A = bufToBigInt(ABuf);
  const B = bufToBigInt(BBuf);
  if (B % SRP_N_3072 === 0n) {
    throw new Error('Invalid SRP6a server public key B');
  }
  const u = bufToBigInt(sha512(bigIntToFixedBuf(A), bigIntToFixedBuf(B)));
  if (u === 0n) throw new Error('Invalid SRP6a u');
  const k = srpComputeK();
  const x = srpComputeX(salt, username, password);
  const base =
    (((B - ((k * modPow(SRP_G_3072, x, SRP_N_3072)) % SRP_N_3072)) % SRP_N_3072) + SRP_N_3072) %
    SRP_N_3072;
  const S = modPow(base, a + u * x, SRP_N_3072);
  const K = sha512(bigIntToFixedBuf(S));
  const M1 = sha512(
    Buffer.from(
      sha512(bigIntToFixedBuf(SRP_N_3072)).map(
        (byte, i) => byte ^ sha512(bigIntToFixedBuf(SRP_G_3072))[i],
      ),
    ),
    sha512(username),
    salt,
    bigIntToFixedBuf(A),
    bigIntToFixedBuf(B),
    K,
  );
  const M2 = sha512(bigIntToFixedBuf(A), M1, K);
  return { K, M1, M2 };
}

export function srpClientCreateA() {
  const a = bufToBigInt(crypto.randomBytes(32)) % SRP_N_3072;
  const A = modPow(SRP_G_3072, a, SRP_N_3072);
  return { a, ABuf: bigIntToFixedBuf(A, SRP_LEN) };
}

export function srpServerStep2(srvState, { ABuf, M1 }) {
  const A = bufToBigInt(ABuf);
  if (A % SRP_N_3072 === 0n) return null;
  const u = bufToBigInt(sha512(bigIntToFixedBuf(A), srvState.BBuf));
  if (u === 0n) return null;
  const S = modPow((A * modPow(srvState.v, u, SRP_N_3072)) % SRP_N_3072, srvState.b, SRP_N_3072);
  const K = sha512(bigIntToFixedBuf(S));
  const expectedM1 = sha512(
    Buffer.from(
      sha512(bigIntToFixedBuf(SRP_N_3072)).map(
        (byte, i) => byte ^ sha512(bigIntToFixedBuf(SRP_G_3072))[i],
      ),
    ),
    sha512(srvState.username),
    srvState.salt,
    bigIntToFixedBuf(A),
    srvState.BBuf,
    K,
  );
  if (!crypto.timingSafeEqual(expectedM1, M1)) {
    return null;
  }
  const M2 = sha512(bigIntToFixedBuf(A), M1, K);
  return {
    sessionKey: K.subarray(0, 32),
    M2,
  };
}

export function makeSec2Iv(noncePrefix, counter) {
  const iv = Buffer.allocUnsafe(12);
  noncePrefix.copy(iv, 0, 0, 8);
  iv.writeUInt32BE(counter, 8);
  return iv;
}

export function sec2Encrypt(sessionKey, noncePrefix, counter, plaintext) {
  const iv = makeSec2Iv(noncePrefix, counter);
  const cipher = crypto.createCipheriv('aes-256-gcm', sessionKey, iv);
  const enc = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([enc, tag]);
}

export function sec2Decrypt(sessionKey, noncePrefix, counter, ciphertextWithTag) {
  if (ciphertextWithTag.length < SEC2_MIN_CMD_CIPHERTEXT_BYTES) {
    return null;
  }
  const iv = makeSec2Iv(noncePrefix, counter);
  const enc = ciphertextWithTag.subarray(0, ciphertextWithTag.length - 16);
  const tag = ciphertextWithTag.subarray(ciphertextWithTag.length - 16);
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', sessionKey, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(enc), decipher.final()]);
  } catch {
    return null;
  }
}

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

export const AT_BUDGET_BASE_MS = 9100;
export const AT_BUDGET_STD_MS = 1000;
export const AT_BUDGET_LONG_MS = 2000;
export const AT_BUDGET_MAX_MS = 20000;

export function getAtCommandDurationMs(rawCmd) {
  const cmd = rawCmd.trim().toUpperCase();
  return cmd === 'AT+VER' || cmd === 'AT+HELP' ? AT_BUDGET_LONG_MS : AT_BUDGET_STD_MS;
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
  if (!/^(0|[1-9]\d*)$/.test(val)) return false;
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
      return num >= 0 && num <= 255;
    case 'ADDR':
      return num >= 0 && num <= 65535;
    case 'KEY':
      return num === 0;
    case 'LBT':
      return num >= 0 && num <= 1;
    case 'MODE':
      return num === 1;
    case 'TXCH':
    case 'RXCH':
      return num >= 0 && num <= 81;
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

// --- DC-24: Console device-code sign-in and gate assignment ---

export const VALID_CONSOLE_AUTH_STATUSES = Object.freeze(['approved', 'denied', 'expired']);

export function isValidConsoleAuthId(id) {
  return Number.isInteger(id) && id >= 1 && id <= MAX_UINT32;
}

export function buildConsoleAuthStart(id) {
  if (!isValidConsoleAuthId(id)) {
    throw new Error(`Invalid console_auth_start id: ${id}`);
  }
  return { type: 'console_auth_start', id };
}

export function validateConsoleAuthStart(msg) {
  if (!msg || typeof msg !== 'object') return false;
  if (msg.type !== 'console_auth_start') return false;
  return isValidConsoleAuthId(msg.id);
}

export function buildConsoleAuthChallenge({ id, code, url, expiresInS = 300 }) {
  if (!isValidConsoleAuthId(id)) {
    throw new Error(`Invalid console_auth_challenge id: ${id}`);
  }
  if (!isValidClaimCode(code)) {
    throw new Error(`Invalid console_auth_challenge code: ${code}`);
  }
  if (typeof url !== 'string' || !url.startsWith('https://')) {
    throw new Error(`Invalid console_auth_challenge url: ${url}`);
  }
  if (!Number.isInteger(expiresInS) || expiresInS <= 0) {
    throw new Error(`Invalid console_auth_challenge expiresInS: ${expiresInS}`);
  }
  return {
    type: 'console_auth_challenge',
    id,
    code,
    url,
    expiresInS,
  };
}

export function validateConsoleAuthChallenge(msg) {
  if (!msg || typeof msg !== 'object') return false;
  if (msg.type !== 'console_auth_challenge') return false;
  if (!isValidConsoleAuthId(msg.id)) return false;
  if (!isValidClaimCode(msg.code)) return false;
  if (typeof msg.url !== 'string' || !msg.url.startsWith('https://')) return false;
  if (!Number.isInteger(msg.expiresInS) || msg.expiresInS <= 0) return false;
  return true;
}

export function buildConsoleAuthResult({ id, status, user, gates }) {
  if (!isValidConsoleAuthId(id)) {
    throw new Error(`Invalid console_auth_result id: ${id}`);
  }
  if (!VALID_CONSOLE_AUTH_STATUSES.includes(status)) {
    throw new Error(`Invalid console_auth_result status: ${status}`);
  }
  const msg = {
    type: 'console_auth_result',
    id,
    status,
  };
  if (user !== undefined) msg.user = user;
  if (gates !== undefined) msg.gates = gates;
  return msg;
}

export function validateConsoleAuthResult(msg) {
  if (!msg || typeof msg !== 'object') return false;
  if (msg.type !== 'console_auth_result') return false;
  if (!isValidConsoleAuthId(msg.id)) return false;
  if (!VALID_CONSOLE_AUTH_STATUSES.includes(msg.status)) return false;
  if (msg.status === 'approved') {
    if (typeof msg.user !== 'string' || msg.user.length === 0) return false;
    if (!Array.isArray(msg.gates)) return false;
    for (const g of msg.gates) {
      if (!g || typeof g !== 'object') return false;
      if (typeof g.phone !== 'string' || g.phone.length === 0) return false;
      if (typeof g.name !== 'string' || g.name.length === 0) return false;
      if (typeof g.assigned !== 'boolean') return false;
    }
  }
  return true;
}

export function buildConsoleGateAssign(id, gatePhone) {
  if (!isValidConsoleAuthId(id)) {
    throw new Error(`Invalid console_gate_assign id: ${id}`);
  }
  if (typeof gatePhone !== 'string' || gatePhone.length === 0) {
    throw new Error(`Invalid gatePhone: ${gatePhone}`);
  }
  return { type: 'console_gate_assign', id, gatePhone };
}

export function validateConsoleGateAssign(msg) {
  if (!msg || typeof msg !== 'object') return false;
  if (msg.type !== 'console_gate_assign') return false;
  if (!isValidConsoleAuthId(msg.id)) return false;
  return typeof msg.gatePhone === 'string' && msg.gatePhone.length > 0;
}

export function buildConsoleGateAssignResult({ id, ok, error }) {
  if (!isValidConsoleAuthId(id)) {
    throw new Error(`Invalid console_gate_assign_result id: ${id}`);
  }
  if (typeof ok !== 'boolean') {
    throw new Error(`Invalid console_gate_assign_result ok: ${ok}`);
  }
  const msg = { type: 'console_gate_assign_result', id, ok };
  if (!ok) {
    if (typeof error !== 'string' || error.length === 0) {
      throw new Error('Failed console_gate_assign_result requires error');
    }
    msg.error = error;
  }
  return msg;
}

export function validateConsoleGateAssignResult(msg) {
  if (!msg || typeof msg !== 'object') return false;
  if (msg.type !== 'console_gate_assign_result') return false;
  if (!isValidConsoleAuthId(msg.id)) return false;
  if (typeof msg.ok !== 'boolean') return false;
  if (!msg.ok && (typeof msg.error !== 'string' || msg.error.length === 0)) {
    return false;
  }
  return true;
}
