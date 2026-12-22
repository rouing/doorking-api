/**
 * @module src/bridge-admin
 *
 * Server-side validation & command builders for remote bridge administration (`AC-21`, `AC-24`..`AC-26`,
 * `PC-7`, `RC-9`, `TC-5`, `UD-F5`, `UD-F12`, `INV-24`).
 */
import ipaddr from 'ipaddr.js';
import type { RadioSettingsValues } from './bridge-devices.ts';
import {
  BRIDGE_WS_PATH,
  extractBridgeHostFromWssUrl,
  hostOf,
  isValidBridgeHost,
  isValidBridgeWssUrl,
} from './bridge-protocol.ts';
import { bridgeAdminFailure } from './transports/bridge-stream.ts';

export interface ConfigSetPayload {
  hostname?: string;
  ethUseStatic?: boolean;
  ethIp?: string;
  ethNetmask?: string;
  ethGateway?: string;
  ethDns?: string;
  serverHost?: string;
  serverUrl?: string;
  mdnsEnabled?: boolean;
  mdnsHostname?: string;
  dnsPrimary?: string;
  dnsBackup?: string;
  ethPhyMode?: number;
  watchdogEnabled?: boolean;
  watchdogTimeoutS?: number;
  ntpEnabled?: boolean;
  ntpServer?: string;
  timezone?: string;
  syslogEnabled?: boolean;
  syslogHost?: string;
  syslogPort?: number;
}

const HOSTNAME_RE = /^[a-z0-9-]{1,32}$/;
const MDNS_HOSTNAME_RE = /^[a-zA-Z0-9-]{0,63}$/;
const NO_CTL_OR_WS_RE = /[\s\x00-\x1f\x7f]/;

function isValidIpv4(value: unknown): value is string {
  return typeof value === 'string' && ipaddr.IPv4.isValidFourPartDecimal(value);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Validates and normalizes a `config_set` request body (`AC-21`, `PC-7`, `UD-F5`, `UD-F12`, `INV-24`).
 * Accepts `RC-5` field names (`ethUseStatic`, `ethIp`, `ethNetmask`, `ethGateway`, `ethDns`) as well as
 * `netMode` (`'dhcp' | 'static'`), `ip`, `mask`, `gw`, `dns`. Strictly rejects any Wi-Fi fields.
 */
export function checkConfigSet(body: unknown): ConfigSetPayload {
  if (!isPlainObject(body)) {
    throw bridgeAdminFailure('invalid_arg', { message: 'Request body must be a JSON object.' });
  }

  for (const key of Object.keys(body)) {
    if (key.toLowerCase().startsWith('wifi')) {
      throw bridgeAdminFailure('invalid_arg', {
        field: key,
        message: 'Wi-Fi settings cannot be changed remotely.',
      });
    }
  }

  const out: ConfigSetPayload = {};

  if (body.hostname !== undefined) {
    if (typeof body.hostname !== 'string' || !HOSTNAME_RE.test(body.hostname)) {
      throw bridgeAdminFailure('invalid_arg', {
        field: 'hostname',
        message: 'Use 1 to 32 characters: lowercase letters, digits and hyphens.',
      });
    }
    out.hostname = body.hostname;
  }

  let ethUseStatic: boolean | undefined;
  if (body.netMode !== undefined) {
    if (body.netMode !== 'dhcp' && body.netMode !== 'static') {
      throw bridgeAdminFailure('invalid_arg', {
        field: 'netMode',
        message: "Network mode must be 'dhcp' or 'static'.",
      });
    }
    ethUseStatic = body.netMode === 'static';
  }
  if (body.ethUseStatic !== undefined) {
    if (typeof body.ethUseStatic !== 'boolean') {
      throw bridgeAdminFailure('invalid_arg', {
        field: 'ethUseStatic',
        message: 'ethUseStatic must be a boolean.',
      });
    }
    if (ethUseStatic !== undefined && ethUseStatic !== body.ethUseStatic) {
      throw bridgeAdminFailure('invalid_arg', {
        field: 'ethUseStatic',
        message: 'netMode and ethUseStatic disagree.',
      });
    }
    ethUseStatic = body.ethUseStatic;
  }
  if (ethUseStatic !== undefined) {
    out.ethUseStatic = ethUseStatic;
  }

  const ipPairs: Array<['ethIp' | 'ethNetmask' | 'ethGateway' | 'ethDns', string, string, boolean]> = [
    ['ethIp', 'ethIp', 'ip', false],
    ['ethNetmask', 'ethNetmask', 'mask', false],
    ['ethGateway', 'ethGateway', 'gw', true],
    ['ethDns', 'ethDns', 'dns', true],
  ];

  for (const [targetKey, primary, alias, allowEmpty] of ipPairs) {
    const hasPrimary = body[primary] !== undefined;
    const hasAlias = body[alias] !== undefined;
    const raw = hasPrimary ? body[primary] : body[alias];
    if (hasPrimary || hasAlias) {
      if (hasPrimary && hasAlias && body[primary] !== body[alias]) {
        throw bridgeAdminFailure('invalid_arg', {
          field: primary,
          message: `${primary} and ${alias} disagree.`,
        });
      }
      if (typeof raw !== 'string' || ((!allowEmpty || raw !== '') && !isValidIpv4(raw))) {
        throw bridgeAdminFailure('invalid_arg', {
          field: hasPrimary ? primary : alias,
          message: allowEmpty
            ? 'Enter an IPv4 address such as 192.0.2.10 (or leave empty to clear).'
            : 'Enter an IPv4 address such as 192.0.2.10.',
        });
      }
      out[targetKey] = raw;
    }
  }

  if (out.ethUseStatic === true && (!out.ethIp || !out.ethNetmask)) {
    throw bridgeAdminFailure('invalid_arg', {
      field: !out.ethIp ? 'ethIp' : 'ethNetmask',
      message: 'A static address needs an IP address and a netmask.',
    });
  }

  if (body.serverHost !== undefined) {
    if (!isValidBridgeHost(body.serverHost)) {
      throw bridgeAdminFailure('invalid_arg', {
        field: 'serverHost',
        message: 'Enter a valid server hostname (optional :443 only).',
      });
    }
    out.serverHost = body.serverHost;
  }

  if (body.serverUrl !== undefined) {
    if (!isValidBridgeWssUrl(body.serverUrl)) {
      throw bridgeAdminFailure('invalid_arg', {
        field: 'serverUrl',
        message: 'Enter a valid wss:// server address.',
      });
    }
    out.serverUrl = body.serverUrl;
  }

  if (out.serverHost !== undefined && out.serverUrl !== undefined) {
    const fromHost = extractBridgeHostFromWssUrl(`wss://${out.serverHost}${BRIDGE_WS_PATH}`);
    const fromUrl = extractBridgeHostFromWssUrl(out.serverUrl);
    if (fromHost !== fromUrl) {
      throw bridgeAdminFailure('invalid_arg', {
        field: 'serverHost',
        message: 'serverHost and serverUrl disagree.',
      });
    }
  }

  for (const boolField of ['mdnsEnabled', 'watchdogEnabled', 'ntpEnabled', 'syslogEnabled'] as const) {
    if (body[boolField] !== undefined) {
      if (typeof body[boolField] !== 'boolean') {
        throw bridgeAdminFailure('invalid_arg', {
          field: boolField,
          message: `${boolField} must be a boolean.`,
        });
      }
      out[boolField] = body[boolField];
    }
  }

  if (body.mdnsHostname !== undefined) {
    if (typeof body.mdnsHostname !== 'string' || !MDNS_HOSTNAME_RE.test(body.mdnsHostname)) {
      throw bridgeAdminFailure('invalid_arg', {
        field: 'mdnsHostname',
        message: 'mDNS hostname must be 0 to 63 letters, digits, or hyphens.',
      });
    }
    out.mdnsHostname = body.mdnsHostname;
  }

  for (const dnsField of ['dnsPrimary', 'dnsBackup'] as const) {
    if (body[dnsField] !== undefined) {
      const val = body[dnsField];
      if (typeof val !== 'string' || val.length > 15 || (val !== '' && !isValidIpv4(val))) {
        throw bridgeAdminFailure('invalid_arg', {
          field: dnsField,
          message: 'Enter an IPv4 address such as 1.1.1.1 (or leave empty to clear).',
        });
      }
      out[dnsField] = val;
    }
  }

  if (body.ethPhyMode !== undefined) {
    if (typeof body.ethPhyMode !== 'number' || !Number.isInteger(body.ethPhyMode) || body.ethPhyMode < 0 || body.ethPhyMode > 4) {
      throw bridgeAdminFailure('invalid_arg', {
        field: 'ethPhyMode',
        message: 'ethPhyMode must be an integer from 0 to 4.',
      });
    }
    out.ethPhyMode = body.ethPhyMode;
  }

  if (body.watchdogTimeoutS !== undefined) {
    if (typeof body.watchdogTimeoutS !== 'number' || !Number.isInteger(body.watchdogTimeoutS) || body.watchdogTimeoutS < 120 || body.watchdogTimeoutS > 3600) {
      throw bridgeAdminFailure('invalid_arg', {
        field: 'watchdogTimeoutS',
        message: 'watchdogTimeoutS must be an integer from 120 to 3600.',
      });
    }
    out.watchdogTimeoutS = body.watchdogTimeoutS;
  }

  for (const [strField, maxLen] of [['ntpServer', 128], ['timezone', 63], ['syslogHost', 128]] as const) {
    if (body[strField] !== undefined) {
      const val = body[strField];
      if (typeof val !== 'string' || val.length > maxLen || NO_CTL_OR_WS_RE.test(val)) {
        throw bridgeAdminFailure('invalid_arg', {
          field: strField,
          message: `${strField} must be a string of at most ${maxLen} non-whitespace characters.`,
        });
      }
      out[strField] = val;
    }
  }

  if (body.syslogPort !== undefined) {
    if (typeof body.syslogPort !== 'number' || !Number.isInteger(body.syslogPort) || body.syslogPort < 1 || body.syslogPort > 65535) {
      throw bridgeAdminFailure('invalid_arg', {
        field: 'syslogPort',
        message: 'syslogPort must be an integer from 1 to 65535.',
      });
    }
    out.syslogPort = body.syslogPort;
  }

  if (Object.keys(out).length === 0) {
    throw bridgeAdminFailure('invalid_arg', {
      message: 'Change at least one setting.',
    });
  }

  return out;
}

// Translates a validated `config_set` payload to match whether the target bridge advertises `serverHost`.
export function translateConfigSetForBridge(
  payload: ConfigSetPayload,
  supportsServerHost: boolean,
): ConfigSetPayload {
  const out: ConfigSetPayload = { ...payload };
  if (supportsServerHost) {
    if (out.serverHost === undefined && out.serverUrl !== undefined) {
      out.serverHost = hostOf(out.serverUrl);
    }
    delete out.serverUrl;
    return out;
  }
  if (out.serverUrl === undefined && out.serverHost !== undefined) {
    out.serverUrl = `wss://${out.serverHost}${BRIDGE_WS_PATH}`;
  }
  delete out.serverHost;
  return out;
}

interface RadioFieldSpec {
  key: keyof RadioSettingsValues;
  at: string;
  label: string;
  min: number;
  max: number;
}

const RADIO_FIELDS: readonly RadioFieldSpec[] = [
  { key: 'sf', at: 'SF', label: 'SF', min: 7, max: 12 },
  { key: 'bw', at: 'BW', label: 'Bandwidth', min: 0, max: 2 },
  { key: 'cr', at: 'CR', label: 'Coding rate', min: 1, max: 4 },
  { key: 'pwr', at: 'PWR', label: 'Power', min: 10, max: 22 },
  { key: 'netId', at: 'NETID', label: 'Network ID', min: 0, max: 65535 },
  { key: 'txCh', at: 'TXCH', label: 'TX channel', min: 0, max: 80 },
  { key: 'rxCh', at: 'RXCH', label: 'RX channel', min: 0, max: 80 },
  { key: 'addr', at: 'ADDR', label: 'Address', min: 0, max: 65535 },
  { key: 'lbt', at: 'LBT', label: 'Listen before talk', min: 0, max: 1 },
  { key: 'key', at: 'KEY', label: 'Key', min: 0, max: 65535 },
];

export interface CheckedRadioSettings {
  values: RadioSettingsValues;
  commands: string[];
  changed: Array<{ key: keyof RadioSettingsValues; label: string; oldVal?: number; newVal: number }>;
}

/**
 * Validates `AC-25` radio settings against `RC-9` ranges, requires far-unit acknowledgement,
 * and emits `AT+<NAME>=<v>` commands in fixed order (`SF, BW, CR, PWR, NETID, TXCH, RXCH, ADDR, LBT, KEY`)
 * for changed fields only (max 8 commands).
 */
export function checkRadioSettings(
  body: unknown,
  prev?: RadioSettingsValues | null,
): CheckedRadioSettings {
  if (!isPlainObject(body)) {
    throw bridgeAdminFailure('invalid_arg', { message: 'Request body must be a JSON object.' });
  }

  if (body.farUnitAcknowledged !== true && body.acknowledgeFarUnit !== true) {
    throw bridgeAdminFailure('invalid_arg', {
      field: 'farUnitAcknowledged',
      message: 'Confirm that the radio at the gate will be changed to match; this bridge cannot change it.',
    });
  }

  const values: RadioSettingsValues = {};
  const commands: string[] = [];
  const changed: CheckedRadioSettings['changed'] = [];

  for (const spec of RADIO_FIELDS) {
    const raw = body[spec.key];
    if (raw === undefined) continue;
    if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < spec.min || raw > spec.max) {
      throw bridgeAdminFailure('invalid_arg', {
        field: spec.key,
        message: `${spec.label} must be from ${spec.min} to ${spec.max}.`,
      });
    }
    values[spec.key] = raw;
    const prevVal = prev?.[spec.key];
    if (prev == null || prevVal !== raw) {
      commands.push(`AT+${spec.at}=${raw}`);
      changed.push({ key: spec.key, label: spec.label, oldVal: prevVal, newVal: raw });
    }
  }

  if (commands.length === 0) {
    throw bridgeAdminFailure('invalid_arg', { message: 'Change at least one setting.' });
  }

  if (commands.length > 8) {
    throw bridgeAdminFailure('invalid_arg', {
      message: 'Send 1 to 8 commands of at most 48 characters each.',
    });
  }

  return { values, commands, changed };
}

const AT_ALLOWED_CHARS_RE = /^[A-Z0-9+=?",]+$/;
const QUERYABLE_NAMES = new Set([
  'SF', 'BW', 'CR', 'PWR', 'NETID', 'LBT', 'MODE', 'TXCH', 'RXCH', 'RSSI', 'ADDR', 'KEY', 'COMM', 'BAUD',
]);
const BARE_NAMES = new Set(['VER', 'HELP']);
const SET_RANGES: Record<string, { min: number; max: number } | undefined> = {
  SF: { min: 7, max: 12 },
  BW: { min: 0, max: 2 },
  CR: { min: 1, max: 4 },
  PWR: { min: 10, max: 22 },
  NETID: { min: 0, max: 65535 },
  LBT: { min: 0, max: 1 },
  MODE: { min: 1, max: 1 },
  TXCH: { min: 0, max: 80 },
  RXCH: { min: 0, max: 80 },
  RSSI: { min: 0, max: 0 },
  ADDR: { min: 0, max: 65535 },
  KEY: { min: 0, max: 65535 },
};

function rejectAt(index: number, command: string, reason: string): never {
  throw bridgeAdminFailure('radio_command_rejected', { index, command, reason });
}

/**
 * Validates and uppercase-normalizes a list of raw AT commands against the `RC-9` allow-list grammar
 * (`AC-26`, `RC-4`). Refuses with `422 BRIDGE_RADIO_REJECTED` carrying the exact failing `index` & `reason`.
 */
export function checkAtCommands(list: unknown): string[] {
  if (!Array.isArray(list) || list.length === 0 || list.length > 8) {
    throw bridgeAdminFailure('invalid_arg', {
      message: 'Send 1 to 8 commands of at most 48 characters each.',
    });
  }

  const normalized: string[] = [];
  let slowCmdCount = 0;

  for (let i = 0; i < list.length; i++) {
    const raw: unknown = list[i];
    if (typeof raw !== 'string') {
      rejectAt(i, String(raw ?? ''), 'command must be a string');
    }
    if (/[\r\n]/.test(raw)) {
      rejectAt(i, raw.replace(/[\r\n]/g, ''), 'CR and LF characters are not allowed');
    }

    const cmd = raw.trim().toUpperCase();
    if (cmd.length === 0 || cmd.length > 48) {
      rejectAt(i, cmd, 'command must be 1 to 48 characters');
    }
    if (!AT_ALLOWED_CHARS_RE.test(cmd)) {
      rejectAt(i, cmd, 'contains disallowed characters');
    }

    if (cmd === '+++' || cmd === 'AT+EXIT' || cmd === 'EXIT') {
      rejectAt(i, cmd, 'firmware manages command mode entry and exit');
    }
    if (!cmd.startsWith('AT+')) {
      rejectAt(i, cmd, 'command must start with AT+');
    }

    const rest = cmd.slice(3);
    if (rest.length === 0) {
      rejectAt(i, cmd, 'missing command name');
    }

    // Bare form: AT+VER, AT+HELP
    if (!rest.includes('=') && !rest.endsWith('?')) {
      if (rest === 'ATE') {
        rejectAt(i, cmd, 'ATE is not allowed because echo is fixed by the bridge profile');
      }
      if (rest === 'ALLP') {
        rejectAt(i, cmd, 'ALLP is not allowed because it changes baud rate and mode');
      }
      if (rest === 'RESTORE') {
        rejectAt(i, cmd, 'RESTORE is not allowed because it resets baud rate to 115200');
      }
      if (!BARE_NAMES.has(rest)) {
        rejectAt(i, cmd, 'unsupported bare command');
      }
      slowCmdCount++;
      if (slowCmdCount > 6) {
        rejectAt(i, cmd, 'at most 6 AT+VER/AT+HELP commands fit in the time budget');
      }
      normalized.push(cmd);
      continue;
    }

    // Query form: AT+<NAME>?
    if (rest.endsWith('?') && !rest.includes('=')) {
      const name = rest.slice(0, -1);
      if (!QUERYABLE_NAMES.has(name)) {
        rejectAt(i, cmd, `query not allowed for ${name || 'command'}`);
      }
      normalized.push(cmd);
      continue;
    }

    // Set form: AT+<NAME>=<value>
    const eqIdx = rest.indexOf('=');
    if (eqIdx <= 0) {
      rejectAt(i, cmd, 'invalid command syntax');
    }
    const name = rest.slice(0, eqIdx);
    const val = rest.slice(eqIdx + 1);
    if (val.length === 0) {
      rejectAt(i, cmd, 'missing value');
    }

    if (name === 'BAUD') {
      rejectAt(i, cmd, 'AT+BAUD is query-only; bridge baud rate is fixed at 19200');
    }
    if (name === 'ATE' || name === 'EXIT' || name === 'ALLP' || name === 'RESTORE') {
      rejectAt(i, cmd, `${name} is not allowed`);
    }

    if (name === 'COMM') {
      if (val !== '"8N1"' && val !== '8N1') {
        rejectAt(i, cmd, 'COMM must be "8N1"');
      }
      normalized.push(cmd);
      continue;
    }

    const range = SET_RANGES[name];
    if (!range) {
      rejectAt(i, cmd, `command ${name} is not in the allow-list`);
    }
    if (!/^\d+$/.test(val)) {
      rejectAt(i, cmd, `${name} value must be an integer from ${range.min} to ${range.max}`);
    }
    const num = Number(val);
    if (!Number.isSafeInteger(num) || num < range.min || num > range.max) {
      rejectAt(i, cmd, `${name} must be from ${range.min} to ${range.max}`);
    }

    normalized.push(cmd);
  }

  return normalized;
}

/** False until bench check B-2 confirms stick query forms and reply formats (`TC-5`). */
export const RADIO_READ_SUPPORTED = false;

/** Returns the `RC-9` query commands for reading radio settings (`TC-5`). */
export function radioQueryCommands(): string[] {
  return RADIO_FIELDS.map((f) => `AT+${f.at}?`);
}

/**
 * Parses a stick query reply for `name` (`TC-5`).
 * Stub returning `null` until bench `B-2` verifies the stick's query reply format.
 */
export function parseRadioQueryReply(_name: string, _reply: string): number | null {
  return null;
}
