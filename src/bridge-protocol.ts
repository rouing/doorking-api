/**
 * @module src/bridge-protocol
 *
 * Wire protocol schemas (`DC-5`..`DC-16`, `DC-21`, `DC-26`, `DC-27`), remote-admin result schemas
 * (`RC-5`, `RC-6`, `RC-12`, `RC-22`..`RC-26`), WebSocket close codes (`DC-7`), and ECDSA P-256 auth
 * verification (`DC-5`, `R1-18`) for DoorKing ESP32-P4 Serial Bridges.
 */
import crypto from 'node:crypto';
import { z } from 'zod';
import { parseP256SpkiKey } from './biometric-keys.ts';
import { deviceIdOf } from './bridge-devices.ts';

export const BRIDGE_WS_PATH = '/api/bridge/v1';
export const BRIDGE_MAX_TEXT_BYTES = 4096;
export const BRIDGE_MAX_BINARY_BYTES = 1024;
export const BRIDGE_P256_SPKI_BYTES = 91;
export const BRIDGE_URL_HOST_MAX = 128;
export const BRIDGE_HOST_MAX_LEN = 131;

const BRIDGE_HOST_CHAR_RE = /^[a-zA-Z0-9.-]+$/;

// Validates a bridge authority (`host` or `host:443`) per DC-1 and firmware `url_host.c`:
// bare host length < 128 bytes BEFORE stripping a single trailing FQDN dot; optional `:443` only.
function parseBridgeAuthority(authority: string): string | null {
  if (!authority || authority.length > BRIDGE_HOST_MAX_LEN) return null;
  for (let i = 0; i < authority.length; i++) {
    const code = authority.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) return null;
  }
  if (authority.includes('/') || authority.includes('?') || authority.includes('#') || authority.includes('@')) {
    return null;
  }
  const colonIdx = authority.indexOf(':');
  if (colonIdx !== -1 && authority.indexOf(':', colonIdx + 1) !== -1) return null;
  const rawHost = colonIdx === -1 ? authority : authority.slice(0, colonIdx);
  if (rawHost.length === 0 || rawHost.length >= BRIDGE_URL_HOST_MAX) return null;
  const host = rawHost.length > 1 && rawHost.endsWith('.') ? rawHost.slice(0, -1) : rawHost;
  if (host.startsWith('.') || host.startsWith('-') || host.endsWith('.') || host.endsWith('-')) return null;
  if (!BRIDGE_HOST_CHAR_RE.test(host) || host.includes('..')) return null;
  if (colonIdx !== -1 && authority.slice(colonIdx + 1) !== '443') return null;
  return host.toLowerCase();
}

export function isValidBridgeHost(value: unknown): value is string {
  return typeof value === 'string' && parseBridgeAuthority(value) !== null;
}

export function extractBridgeHostFromWssUrl(value: unknown): string | null {
  if (typeof value !== 'string' || !value.startsWith('wss://')) return null;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) return null;
  }
  if (value.includes('?') || value.includes('#')) return null;
  const slashIdx = value.indexOf('/', 6);
  if (slashIdx === -1 || value.slice(slashIdx) !== BRIDGE_WS_PATH) return null;
  return parseBridgeAuthority(value.slice(6, slashIdx));
}

export function isValidBridgeWssUrl(value: unknown): value is string {
  return extractBridgeHostFromWssUrl(value) !== null;
}

// Extracts lowercase host from a bridge URL (returns '' for empty or unparseable input).
export function hostOf(url: string): string {
  if (!url) return '';
  const strict = extractBridgeHostFromWssUrl(url);
  if (strict !== null) return strict;
  try {
    const parsed = new URL(url);
    if (!['wss:', 'ws:', 'https:', 'http:'].includes(parsed.protocol)) return '';
    const host = parsed.hostname.toLowerCase().replace(/\.$/, '');
    return parsed.port && parsed.port !== '443' ? `${host}:${parsed.port}` : host;
  } catch {
    return '';
  }
}

export const BRIDGE_CLOSE_CODES = Object.freeze({
  NORMAL: 1000,
  GOING_AWAY: 1001,
  POLICY_VIOLATION: 1008,
  MESSAGE_TOO_BIG: 1009,
  SERVICE_RESTART: 1012,
  TRY_AGAIN_LATER: 1013,
  AUTH_FAILED: 4001,
  REPLACED: 4002,
  REVOKED: 4003,
  PENDING_EXPIRED: 4004,
  ALREADY_CONNECTED: 4009,
} as const);

const printableAscii = (min: number, max: number) =>
  z.string().min(min).max(max).regex(/^[\x20-\x7e]+$/);

const positiveInt32 = z.number().int().min(1).max(0xffffffff);
const uint32 = z.int().min(0).max(0xffffffff);
const deviceIdSchema = z.string().regex(/^[0-9a-f]{16}$/);
const sha256HexSchema = z.string().regex(/^[0-9a-f]{64}$/);

export const BridgeStateEnum = z.enum(['pending', 'unassigned', 'assigned']);
export const BridgeBoardVariantEnum = z.enum(['p4-eth', 'p4-wifi6', 'p4-nano']);
export const BridgeKeySourceEnum = z.enum(['ecdsa_efuse', 'nvs_sw']);
export const BridgeLinkEnum = z.enum(['ethernet', 'wifi']);
export const BridgeRadioStateEnum = z.enum(['ok', 'busy', 'unknown', 'updating', 'replug_needed']);
export const BridgeBusyReasonEnum = z.enum([
  'radio_command',
  'radio_update_mode',
  'restarting',
  'stick_update',
  'stick_replug_needed',
  'radio_unconfirmed',
]);
export const BridgeErrorCodeEnum = z.enum([
  'overflow',
  'serial_unavailable',
  'serial_write_timeout',
  'usb_disconnected',
  'radio_command_mode',
]);

// --- Device <-> Server WebSocket Messages (DC-5..DC-16, DC-21, DC-26, DC-27) ---

export const AuthMsgSchema = z.strictObject({
  type: z.literal('auth'),
  v: z.literal(1),
  deviceId: deviceIdSchema,
  publicKey: z.string().min(1).max(512),
  signature: z.string().min(1).max(512),
});

export const HelloMsgSchema = z.object({
  type: z.literal('hello'),
  protocol: z.literal(1),
  firmware: printableAscii(1, 64),
  board: printableAscii(1, 64),
  boardVariant: BridgeBoardVariantEnum,
  chipRev: printableAscii(1, 16),
  keySource: BridgeKeySourceEnum,
  link: BridgeLinkEnum,
  serialReady: z.boolean(),
  serialBaud: z.int().min(1),
  linked: z.boolean().default(false),
  localUserGen: uint32.default(0),
  claimCodeHash: sha256HexSchema.optional(),
  features: z.array(printableAscii(1, 64)).max(32),
}).passthrough().superRefine((val, ctx) => {
  if (val.linked && val.claimCodeHash !== undefined) {
    ctx.addIssue({
      code: 'custom',
      path: ['claimCodeHash'],
      message: 'claimCodeHash is only allowed when linked is false',
    });
  }
});

export const SessionAckMsgSchema = z.strictObject({
  type: z.literal('session_ack'),
  id: positiveInt32,
  state: z.enum(['open', 'closed', 'busy']),
  reason: BridgeBusyReasonEnum.optional(),
});

export const CreditMsgSchema = z.strictObject({
  type: z.literal('credit'),
  id: positiveInt32,
  written: z.int().min(0),
});

export const StatusMsgSchema = z.object({
  type: z.literal('status'),
  serialReady: z.boolean(),
  link: BridgeLinkEnum,
  wifiRssi: z.int().min(-127).max(0).optional(),
  uptimeS: z.int().min(0),
  rxBytes: z.int().min(0),
  txBytes: z.int().min(0),
  dropped: z.int().min(0),
  serialBaud: z.int().min(1),
  radio: BridgeRadioStateEnum,
  linked: z.boolean().default(false),
  localUserGen: uint32.default(0),
}).passthrough();

export const ErrorMsgSchema = z.strictObject({
  type: z.literal('error'),
  code: BridgeErrorCodeEnum,
});

export const ButtonMsgSchema = z.strictObject({
  type: z.literal('button'),
  press: z.literal('short'),
});

export const AdminResultMsgSchema = z.object({
  type: z.literal('admin_result'),
  id: positiveInt32,
  ok: z.boolean(),
  error: printableAscii(1, 64).optional(),
  field: printableAscii(1, 64).optional(),
  index: z.int().min(0).optional(),
}).passthrough();

export const ConsoleAuthStartMsgSchema = z.strictObject({
  type: z.literal('console_auth_start'),
  id: positiveInt32,
});

export const ConsoleGateAssignMsgSchema = z.strictObject({
  type: z.literal('console_gate_assign'),
  id: positiveInt32,
  gatePhone: z.string().min(1).max(32),
});

export const OtaProgressMsgSchema = z.object({
  type: z.literal('ota_progress'),
  releaseId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
  bytesWritten: uint32,
  totalBytes: uint32,
  percent: z.int().min(0).max(100),
});

export const OtaResultMsgSchema = z.object({
  type: z.literal('ota_result'),
  releaseId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
  ok: z.boolean(),
  error: printableAscii(1, 64).optional(),
  restarting: z.boolean().optional(),
});

export const OtaRequestMsgSchema = z.strictObject({
  type: z.literal('ota_request'),
  version: z.string().min(1).max(32),
});

// --- Remote Admin Op Result Schemas (RC-5, RC-6, RC-12, RC-22..RC-26) ---
// Each schema strips unknown fields when validating `ok: true` results.

export const StatusGetResultSchema = z.object({
  firmware: printableAscii(1, 64),
  idf: printableAscii(1, 64),
  boardVariant: BridgeBoardVariantEnum,
  chipRev: printableAscii(1, 16),
  keySource: BridgeKeySourceEnum,
  features: z.array(printableAscii(1, 64)).max(32),
  flashEncryptionEnabled: z.boolean(),
  nvsEncrypted: z.boolean(),
  uptimeS: z.int().min(0),
  resetReason: printableAscii(1, 64),
  crash: z.object({ task: z.string(), pc: z.string() }).nullable(),
  heap: z.object({
    internalFree: z.int().min(0),
    internalMinFree: z.int().min(0),
    psramFree: z.int().min(0),
  }),
  stacks: z.record(z.string(), z.int().min(0)),
  network: z.object({
    link: BridgeLinkEnum,
    ethLinkUp: z.boolean(),
    ipv4Mode: z.string(),
    ipv4: z.string(),
    gateway: z.string(),
    dns: z.string(),
    wifiSsid: z.string().nullable().optional(),
    wifiRssi: z.int().min(-127).max(0).nullable().optional(),
  }),
  server: z.object({
    host: z.string().optional(),
    url: z.string().optional(),
    state: z.string(),
  }).refine((s) => s.host !== undefined || s.url !== undefined, {
    message: 'server.host or server.url is required',
  }),
  serial: z.object({
    ready: z.boolean(),
    baud: z.int().min(1),
    usbVid: z.union([z.string(), z.int()]).nullable().optional(),
    usbPid: z.union([z.string(), z.int()]).nullable().optional(),
    rxBytes: z.int().min(0),
    txBytes: z.int().min(0),
    dropped: z.int().min(0),
  }),
  radio: z.object({
    state: BridgeRadioStateEnum,
    profileVerified: z.boolean(),
    lastResult: z.string().nullable(),
  }),
  config: z.object({
    configured: z.boolean(),
    linked: z.boolean(),
    lastChange: z.enum(['none', 'committed', 'reverted']),
  }),
  clock: z.object({
    floorSet: z.boolean(),
    lastServerTimeAt: z.union([z.string(), z.int()]).nullable(),
  }),
  bleActive: z.boolean().optional(),
});

const BridgeExtendedConfigFields = {
  mdnsEnabled: z.boolean().optional(),
  mdnsHostname: z.string().max(63).optional(),
  dnsPrimary: z.string().max(15).optional(),
  dnsBackup: z.string().max(15).optional(),
  ethPhyMode: z.number().int().min(0).max(4).optional(),
  watchdogEnabled: z.boolean().optional(),
  watchdogTimeoutS: z.number().int().min(120).max(3600).optional(),
  ntpEnabled: z.boolean().optional(),
  ntpServer: z.string().max(128).optional(),
  timezone: z.string().max(63).optional(),
  syslogEnabled: z.boolean().optional(),
  syslogHost: z.string().max(128).optional(),
  syslogPort: z.number().int().min(1).max(65535).optional(),
};

export const ConfigGetResultSchema = z.object({
  hostname: z.string(),
  ethUseStatic: z.boolean(),
  ethIp: z.string(),
  ethNetmask: z.string(),
  ethGateway: z.string(),
  ethDns: z.string(),
  serverHost: z.string().optional(),
  serverUrl: z.string().optional(),
  configured: z.boolean(),
  wifiSsid: z.string().optional(),
  wifiPassSet: z.boolean().optional(),
  ...BridgeExtendedConfigFields,
}).refine((c) => c.serverHost !== undefined || c.serverUrl !== undefined, {
  message: 'serverHost or serverUrl is required',
});

export const ConfigSetParamsSchema = z.object({
  hostname: z.string().min(1).max(32).optional(),
  ethUseStatic: z.boolean().optional(),
  ethIp: z.string().max(15).optional(),
  ethNetmask: z.string().max(15).optional(),
  ethGateway: z.string().max(15).optional(),
  ethDns: z.string().max(15).optional(),
  serverHost: z.string().max(BRIDGE_HOST_MAX_LEN).optional(),
  serverUrl: z.string().max(256).optional(),
  ...BridgeExtendedConfigFields,
});

export const ConfigSetResultSchema = z.union([
  z.object({
    restarting: z.literal(true),
    trial: z.boolean().optional(),
    trialSeconds: z.int().min(0).optional(),
  }),
  z.object({
    restarting: z.literal(false),
    trial: z.boolean().optional(),
  }),
]);

export const RadioAtResultSchema = z.object({
  entered: z.boolean(),
  results: z.array(z.object({
    command: z.string(),
    reply: z.string(),
    ok: z.boolean(),
  })),
  exitConfirmed: z.boolean(),
  radio: z.enum(['ok', 'unknown']),
});

export const RadioRecoverResultSchema = z.object({
  entered: z.boolean(),
  exitConfirmed: z.boolean(),
  radio: BridgeRadioStateEnum,
});

export const RestartResultSchema = z.object({
  restarting: z.literal(true),
});

export const LogsGetResultSchema = z.object({
  since: uint32,
  next: uint32,
  lost: z.boolean(),
  text: z.string(),
});

export const LocalAuthGrantResultSchema = z.object({
  grantId: z.string(),
  expiresInS: z.int().min(1),
});

export const LocalUserSetResultSchema = z.object({
  generation: z.int().min(1),
  linked: z.literal(true),
});

export const OtaStartResultSchema = z.object({
  accepted: z.literal(true),
  releaseId: z.string(),
});

export const OtaStatusResultSchema = z.object({
  state: z.enum(['idle', 'downloading', 'verifying', 'rebooting']),
  releaseId: z.string().optional(),
  version: z.string().optional(),
  percent: z.int().min(0).max(100),
  bytesWritten: z.int().min(0),
  totalBytes: z.int().min(0),
  lastResult: z.object({
    releaseId: z.string(),
    ok: z.boolean(),
    error: printableAscii(1, 64).optional(),
  }).optional(),
});

export const OtaAbortResultSchema = z.object({
  aborted: z.literal(true),
});

export const E220ConfigResultSchema = z.object({
  address: z.int().min(0).max(65535),
  baudIdx: z.int().min(0).max(7),
  parityIdx: z.int().min(0).max(3),
  airRateIdx: z.int().min(0).max(7),
  packetSizeIdx: z.int().min(0).max(3),
  channelRssi: z.boolean(),
  powerIdx: z.int().min(0).max(3),
  channel: z.int().min(0).max(83),
  rssiByte: z.boolean(),
  fixedMode: z.boolean(),
  lbt: z.boolean(),
  worTx: z.boolean(),
  worCycleIdx: z.int().min(0).max(7),
  keySet: z.boolean(),
  verMajor: z.int(),
  verMinor: z.int(),
  bandCode: z.int(),
  capDbm: z.int(),
  fwCode: z.string(),
  devType: z.string(),
  freqKhz: z.int(),
});

export const E220WriteParamsSchema = z.strictObject({
  address: z.int().min(0).max(65535),
  baudIdx: z.int().min(0).max(7),
  parityIdx: z.int().min(0).max(3),
  airRateIdx: z.int().min(0).max(7),
  packetSizeIdx: z.int().min(0).max(3),
  channelRssi: z.boolean(),
  powerIdx: z.int().min(0).max(3),
  channel: z.int().min(0).max(83),
  rssiByte: z.boolean(),
  fixedMode: z.boolean(),
  lbt: z.boolean(),
  worTx: z.boolean(),
  worCycleIdx: z.int().min(0).max(7),
  key: z.number().int().min(0).max(65535).optional(),
});

export const BleSetResultSchema = z.object({
  enabled: z.boolean(),
});

export const RtcResultSchema = z.object({
  epoch: z.number().int(),
  iso: z.string(),
  sntpSynced: z.boolean(),
  timezone: z.string(),
});

export const LogLevelEnum = z.enum(['none', 'error', 'warn', 'info', 'debug', 'verbose']);

export const LogLevelSetResultSchema = z.object({
  tag: z.string(),
  level: LogLevelEnum,
});

export const CoredumpGetResultSchema = z.object({
  present: z.boolean(),
  totalBytes: z.number().int().min(0),
  offset: z.number().int().min(0),
  b64: z.string(),
  done: z.boolean(),
  erased: z.boolean().optional(),
  summary: z.object({ task: z.string(), pc: z.string() }).nullable().optional(),
});

export const RC_RESULT_SCHEMAS = {
  status_get: StatusGetResultSchema,
  config_get: ConfigGetResultSchema,
  config_set: ConfigSetResultSchema,
  radio_at: RadioAtResultSchema,
  radio_recover: RadioRecoverResultSchema,
  restart: RestartResultSchema,
  logs_get: LogsGetResultSchema,
  local_auth_grant: LocalAuthGrantResultSchema,
  local_user_set: LocalUserSetResultSchema,
  ota_start: OtaStartResultSchema,
  ota_status: OtaStatusResultSchema,
  ota_abort: OtaAbortResultSchema,
  e220_read: E220ConfigResultSchema,
  e220_write: E220ConfigResultSchema,
  ble_set: BleSetResultSchema,
  rtc_get: RtcResultSchema,
  rtc_set: RtcResultSchema,
  loglevel_set: LogLevelSetResultSchema,
  coredump_get: CoredumpGetResultSchema,
} as const;

export const ADMIN_OP_RESULT_SCHEMAS = RC_RESULT_SCHEMAS;
export type BridgeAdminOp = keyof typeof RC_RESULT_SCHEMAS;
export type ConfigSetParams = z.infer<typeof ConfigSetParamsSchema>;
export type E220ConfigResult = z.infer<typeof E220ConfigResultSchema>;
export type E220WriteParams = z.infer<typeof E220WriteParamsSchema>;
export type BleSetResult = z.infer<typeof BleSetResultSchema>;
export type RtcResult = z.infer<typeof RtcResultSchema>;
export type LogLevel = z.infer<typeof LogLevelEnum>;
export type LogLevelSetResult = z.infer<typeof LogLevelSetResultSchema>;
export type CoredumpGetResult = z.infer<typeof CoredumpGetResultSchema>;

export type AuthMsg = z.infer<typeof AuthMsgSchema>;
export type HelloMsg = z.infer<typeof HelloMsgSchema>;
export type SessionAckMsg = z.infer<typeof SessionAckMsgSchema>;
export type CreditMsg = z.infer<typeof CreditMsgSchema>;
export type StatusMsg = z.infer<typeof StatusMsgSchema>;
export type ErrorMsg = z.infer<typeof ErrorMsgSchema>;
export type ButtonMsg = z.infer<typeof ButtonMsgSchema>;
export type AdminResultMsg = z.infer<typeof AdminResultMsgSchema>;
export type ConsoleAuthStartMsg = z.infer<typeof ConsoleAuthStartMsgSchema>;
export type ConsoleGateAssignMsg = z.infer<typeof ConsoleGateAssignMsgSchema>;
export type OtaProgressMsg = z.infer<typeof OtaProgressMsgSchema>;
export type OtaResultMsg = z.infer<typeof OtaResultMsgSchema>;
export type OtaRequestMsg = z.infer<typeof OtaRequestMsgSchema>;

export type ParsedDeviceMsg =
  | { kind: 'auth'; msg: AuthMsg }
  | { kind: 'hello'; msg: HelloMsg }
  | { kind: 'session_ack'; msg: SessionAckMsg }
  | { kind: 'credit'; msg: CreditMsg }
  | { kind: 'status'; msg: StatusMsg }
  | { kind: 'error'; msg: ErrorMsg }
  | { kind: 'button'; msg: ButtonMsg }
  | { kind: 'admin_result'; msg: AdminResultMsg }
  | { kind: 'console_auth_start'; msg: ConsoleAuthStartMsg }
  | { kind: 'console_gate_assign'; msg: ConsoleGateAssignMsg }
  | { kind: 'ota_progress'; msg: OtaProgressMsg }
  | { kind: 'ota_result'; msg: OtaResultMsg }
  | { kind: 'ota_request'; msg: OtaRequestMsg }
  | { kind: 'unknown'; type: string }
  | { kind: 'invalid' };

const DEVICE_MSG_SCHEMAS = {
  auth: AuthMsgSchema,
  hello: HelloMsgSchema,
  session_ack: SessionAckMsgSchema,
  credit: CreditMsgSchema,
  status: StatusMsgSchema,
  error: ErrorMsgSchema,
  button: ButtonMsgSchema,
  admin_result: AdminResultMsgSchema,
  console_auth_start: ConsoleAuthStartMsgSchema,
  console_gate_assign: ConsoleGateAssignMsgSchema,
  ota_progress: OtaProgressMsgSchema,
  ota_result: OtaResultMsgSchema,
  ota_request: OtaRequestMsgSchema,
} as const;

/** Parses an incoming text frame from a bridge device without logging invalid payloads (`DC-6`, `DC-10`, `R1-19`). */
export function parseDeviceMessage(rawText: string): ParsedDeviceMsg {
  let obj: unknown;
  try {
    obj = JSON.parse(rawText);
  } catch {
    return { kind: 'invalid' };
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    return { kind: 'invalid' };
  }
  const type = (obj as { type?: unknown }).type;
  if (typeof type !== 'string' || !type) {
    return { kind: 'invalid' };
  }
  const schema = (DEVICE_MSG_SCHEMAS as Record<string, z.ZodType | undefined>)[type];
  if (!schema) {
    return { kind: 'unknown', type };
  }
  const parsed = schema.safeParse(obj);
  if (!parsed.success) {
    return { kind: 'invalid' };
  }
  return { kind: type, msg: parsed.data } as ParsedDeviceMsg;
}

/** Builds the canonical `DC-5` signing input string for bridge `auth` verification. */
export function authSigningInput(host: string, deviceId: string, nonce: string): string {
  return `dks-bridge-auth-v1\n${host}\n${deviceId}\n${nonce}`;
}

export type VerifyBridgeAuthResult =
  | { ok: true; deviceId: string; spkiBase64: string; keyObject: crypto.KeyObject }
  | { ok: false; reason: string };

/**
 * Verifies a bridge `auth` message (`DC-5`, `R1-18`):
 * - `msg.deviceId === headerDeviceId`
 * - `msg.publicKey` is a canonical 91-byte DER SPKI P-256 key (`re-export === received bytes`)
 * - `deviceIdOf(spkiDer) === msg.deviceId`
 * - `crypto.verify('sha256', authSigningInput(host, deviceId, nonce), keyObject, derSignature)` succeeds
 */
export function verifyBridgeAuth(
  msg: AuthMsg,
  opts: { host: string; nonce: string; headerDeviceId: string },
): VerifyBridgeAuthResult {
  if (msg.deviceId !== opts.headerDeviceId) {
    return { ok: false, reason: 'device_id_mismatch' };
  }

  let spkiBase64: string;
  let keyObject: crypto.KeyObject;
  let der: Buffer;
  try {
    der = Buffer.from(msg.publicKey.trim(), 'base64');
    if (der.length !== BRIDGE_P256_SPKI_BYTES) {
      return { ok: false, reason: 'invalid_spki_length' };
    }
    ({ spkiBase64, keyObject } = parseP256SpkiKey(msg.publicKey, 'Bridge'));
    const canonical = keyObject.export({ format: 'der', type: 'spki' });
    if (Buffer.compare(canonical, der) !== 0) {
      return { ok: false, reason: 'non_canonical_spki' };
    }
  } catch {
    return { ok: false, reason: 'invalid_public_key' };
  }

  if (deviceIdOf(der) !== msg.deviceId) {
    return { ok: false, reason: 'fingerprint_mismatch' };
  }

  let sigDer: Buffer;
  try {
    sigDer = Buffer.from(msg.signature.trim(), 'base64');
    if (sigDer.length < 8 || sigDer.length > 128) {
      return { ok: false, reason: 'invalid_signature' };
    }
    const payload = Buffer.from(authSigningInput(opts.host, msg.deviceId, opts.nonce), 'utf8');
    if (!crypto.verify('sha256', payload, keyObject, sigDer)) {
      return { ok: false, reason: 'signature_mismatch' };
    }
  } catch {
    return { ok: false, reason: 'invalid_signature' };
  }

  return { ok: true, deviceId: msg.deviceId, spkiBase64, keyObject };
}
