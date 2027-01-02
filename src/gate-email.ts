/**
 * @module src/gate-email
 *
 * Per-gate outbound email settings (`gate_email_settings`): platform-default display name & Reply-To overrides, or
 * per-gate BYO SMTP with AES-256-GCM encrypted passwords, SSRF/DNS-rebinding IP pinning, port allowlisting,
 * anti-exfiltration password preservation, and sanitized test delivery.
 */
import dns from 'node:dns/promises';
import net from 'node:net';
import ipaddr from 'ipaddr.js';
import nodemailer from 'nodemailer';
import { getGateLogoByPhone } from './branding.ts';
import { decrypt, encrypt, one, phoneDigits, run, transaction, type Store } from './db.ts';
import { renderHtmlEmail, type EmailAttachment, type Mailer } from './email.ts';
import { httpError } from './errors.ts';
import { isBlockedIp } from './net-safety.ts';
import { checkEmail } from './users.ts';
import { isValidDnsLabel } from './text.ts';
import type {
  DormantNote,
  GateEmailMode,
  GateEmailSettingsInfo,
  GateEmailTestResult,
  GateSmtpPublicInfo,
  GateSmtpSecurity,
} from './types.ts';

export type {
  GateEmailMode,
  GateEmailSettingsInfo,
  GateEmailTestResult,
  GateSmtpPublicInfo,
  GateSmtpSecurity,
};

/** Permitted outbound SMTP ports for per-gate BYO SMTP (blocks arbitrary internal service port scanning). */
export const ALLOWED_SMTP_PORTS: ReadonlySet<number> = new Set([25, 465, 587, 2525] as const);

const SMTP_SECURITIES = new Set<GateSmtpSecurity>(['smtps', 'starttls', 'auto']);
// eslint-disable-next-line no-control-regex -- intentionally rejects ASCII control chars in SMTP settings
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const HEADER_INJECTION_RE = /[\r\n\0]/;
const STRICT_EMAIL_RE = /^[^\s<>@,"';]+@[^\s<>@,"';]+\.[^\s<>@,"';]+$/;
const ANGLE_EMAIL_RE = /<\s*([^\s<>@,"';]+@[^\s<>@,"';]+\.[^\s<>@,"';]+)\s*>\s*$/;
const BLOCKED_SMTP_HOST_RE = /^(localhost|.*\.(localhost|local|internal|arpa))$/i;
const DNS_TIMEOUT_MS = 10_000;
const MAX_HOST_LEN = 253;
const MAX_FROM_NAME_LEN = 100;
const MAX_SMTP_USER_LEN = 254;
const MAX_SMTP_PASSWORD_LEN = 512;

export type SmtpDnsLookupFn = (
  hostname: string,
  opts: { all: true },
) => Promise<Array<{ address: string; family: number }>>;

export interface ResolveSafeSmtpHostOptions {
  /** Test-only escape hatch allowing loopback/private hosts. Never enable in production. */
  allowLocal?: boolean;
  /** Optional DNS lookup override (for deterministic SSRF/DNS-rebinding tests). */
  dnsLookup?: SmtpDnsLookupFn;
  /** DNS lookup timeout in milliseconds (default: 10000). */
  timeoutMs?: number;
}

export interface ResolvedSmtpHost {
  originalHost: string;
  pinnedIp: string;
  family: 4 | 6;
  isLiteralIp: boolean;
}

export interface GateSmtpRuntimeConfig {
  host: string;
  port: number;
  security: GateSmtpSecurity;
  username: string;
  password: string;
  fromAddress: string;
}

export interface GateEmailRuntimeConfig {
  mode: GateEmailMode;
  fromName: string;
  replyTo: string;
  smtp: GateSmtpRuntimeConfig | null;
  testedAt: string | null;
  updatedBy: string;
  updatedAt: string | null;
}

export interface GateSmtpMessage {
  from: string;
  replyTo?: string;
  to: string;
  subject: string;
  text: string;
  html?: string;
  attachments?: EmailAttachment[];
}

export interface PlatformEmailContext {
  enabled: boolean;
  from: string;
}

export interface GateEmailSendOptions extends ResolveSafeSmtpHostOptions {
  /** Optional custom transport factory (primarily for unit tests). */
  createTransport?: typeof nodemailer.createTransport;
}

export interface GateEmailOptions extends GateEmailSendOptions {
  /** Optional override for per-gate SMTP delivery (for unit/route tests). */
  sendGateSmtp?: (smtp: GateSmtpRuntimeConfig, message: GateSmtpMessage) => Promise<void>;
}

interface GateEmailRow {
  phone: string;
  mode: string;
  from_name: string;
  reply_to: string;
  smtp_host: string;
  smtp_port: number;
  smtp_security: string;
  smtp_user: string;
  smtp_password: string;
  from_address: string;
  tested_at: string | Date | null;
  updated_by: string;
  updated_at: string | Date | null;
}

function isoOrNull(val: string | Date | null | undefined): string | null {
  if (!val) return null;
  if (val instanceof Date) return val.toISOString();
  const parsed = new Date(val);
  return Number.isNaN(parsed.getTime()) ? String(val) : parsed.toISOString();
}

function assertNoHeaderInjection(value: string, label: string): void {
  if (HEADER_INJECTION_RE.test(value)) {
    throw httpError(`${label} contains invalid line break or null characters`, 400);
  }
}

function assertNoControlChars(value: string, label: string): void {
  if (CONTROL_CHAR_RE.test(value)) {
    throw httpError(`${label} contains invalid control characters`, 400);
  }
}

function validateSingleEmail(raw: unknown, label: string, required: boolean): string {
  if (raw === undefined || raw === null || raw === '') {
    if (required) throw httpError(`${label} is required`, 400);
    return '';
  }
  if (typeof raw !== 'string') throw httpError(`${label} must be a string`, 400);
  assertNoControlChars(raw, label);
  const trimmed = raw.trim();
  if (!trimmed) {
    if (required) throw httpError(`${label} is required`, 400);
    return '';
  }
  if (/[<>,"';\s]/.test(trimmed)) {
    throw httpError(`${label} must be a single plain email address`, 400);
  }
  const normalized = checkEmail(trimmed);
  if (!normalized || !STRICT_EMAIL_RE.test(normalized)) {
    throw httpError(`${label} doesn't look like a valid email address`, 400);
  }
  return normalized;
}

/**
 * Extracts a bare email address from `"Display Name" <addr@example.com>` or bare `addr@example.com`.
 * Returns `''` if missing, malformed, or containing control characters.
 *
 * @param from - Raw From header value or bare email address.
 * @returns Bare email address, or `''` when none can be safely extracted.
 */
export function extractEmailAddress(from: string): string {
  if (typeof from !== 'string') return '';
  if (CONTROL_CHAR_RE.test(from)) return '';
  const trimmed = from.trim();
  if (!trimmed) return '';
  if (trimmed.includes('<') || trimmed.includes('>')) {
    const match = ANGLE_EMAIL_RE.exec(trimmed);
    if (!match) return '';
    const candidate = (match[1] ?? '').trim();
    return candidate.length <= 254 && STRICT_EMAIL_RE.test(candidate) ? candidate : '';
  }
  return trimmed.length <= 254 && STRICT_EMAIL_RE.test(trimmed) ? trimmed : '';
}

/**
 * Formats an RFC-5322 `From` header from a display name and bare email address, rejecting control characters and
 * angle brackets to prevent header injection.
 *
 * @param displayName - Human-readable sender name (optional; empty returns bare address).
 * @param emailAddress - Bare sender email address.
 * @returns Formatted `From` header string.
 * @throws HTTP 400 error on invalid address or control characters.
 */
export function formatFromHeader(displayName: string, emailAddress: string): string {
  if (typeof emailAddress !== 'string') throw httpError('Invalid From email address', 400);
  assertNoControlChars(emailAddress, 'From email address');
  const addr = emailAddress.trim();
  if (!addr || addr.length > 254 || /[<>,"';\s]/.test(addr) || !STRICT_EMAIL_RE.test(addr)) {
    throw httpError('Invalid From email address', 400);
  }
  if (typeof displayName !== 'string') throw httpError('From display name must be a string', 400);
  assertNoControlChars(displayName, 'From display name');
  const cleanName = displayName.trim();
  if (!cleanName) return addr;
  const quoted = cleanName.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  return `"${quoted}" <${addr}>`;
}

/**
 * Validates an SMTP host against SSRF and resolves all DNS records to pin a safe public IP at send time (closing
 * DNS-rebinding TOCTOU). Rejects single-label hostnames, reserved suffixes (`*.localhost`, `*.local`, `*.internal`,
 * `*.arpa`), schemes/ports, and any host resolving to a non-unicast IP. Prefers IPv4 for IPv4-only egress compatibility.
 *
 * @param host - Raw SMTP hostname or IP literal.
 * @param [opts] - Validation and DNS lookup options.
 * @returns Resolved host metadata with pinned IP address.
 * @throws HTTP 400 error if the host is invalid, unresolvable, or resolves to a blocked IP.
 */
export async function resolveSafeSmtpHost(
  host: string,
  opts: ResolveSafeSmtpHostOptions = {},
): Promise<ResolvedSmtpHost> {
  const { allowLocal = false, dnsLookup, timeoutMs = DNS_TIMEOUT_MS } = opts;
  if (typeof host !== 'string') throw httpError('SMTP host is required', 400);
  assertNoControlChars(host, 'SMTP host');
  const trimmed = host.trim().toLowerCase();
  if (!trimmed) throw httpError('SMTP host is required', 400);
  if (trimmed.length > MAX_HOST_LEN) {
    throw httpError(`SMTP host must be at most ${MAX_HOST_LEN} characters`, 400);
  }
  if (/[\s/@?#\\%,]/.test(trimmed)) {
    throw httpError(
      'SMTP host must be a bare hostname or IP address without a scheme, path, or credentials',
      400,
    );
  }

  // Handle optional brackets strictly for IPv6 literals like `[::1]`.
  let candidate = trimmed;
  if (candidate.startsWith('[') || candidate.endsWith(']')) {
    if (!candidate.startsWith('[') || !candidate.endsWith(']')) {
      throw httpError('SMTP host has invalid brackets', 400);
    }
    const inner = candidate.slice(1, -1);
    if (!net.isIPv6(inner)) {
      throw httpError('SMTP host has an invalid IPv6 literal', 400);
    }
    candidate = inner;
  }

  const ipVersion = net.isIP(candidate);
  if (ipVersion === 4 || ipVersion === 6) {
    if (!ipaddr.isValid(candidate)) {
      throw httpError('SMTP host is not a valid IP address', 400);
    }
    if (!allowLocal && isBlockedIp(candidate)) {
      throw httpError('SMTP host cannot target a private, loopback, or reserved IP address', 400);
    }
    return {
      originalHost: candidate,
      pinnedIp: candidate,
      family: ipVersion,
      isLiteralIp: true,
    };
  }

  // Non-IP hostname: reject colons (schemes like `smtp://...` or `host:587`).
  if (candidate.includes(':')) {
    throw httpError('SMTP host must not include a scheme or port number', 400);
  }

  const labels = candidate.split('.');
  if (labels.some((label) => !isValidDnsLabel(label))) {
    throw httpError('SMTP host is not a valid hostname', 400);
  }

  if (!allowLocal) {
    if (!candidate.includes('.')) {
      throw httpError(
        'SMTP host must be a fully qualified domain name (single-label hostnames are not allowed)',
        400,
      );
    }
    if (BLOCKED_SMTP_HOST_RE.test(candidate)) {
      throw httpError('SMTP host cannot target localhost or internal domains', 400);
    }
  }

  const lookup: SmtpDnsLookupFn = dnsLookup ?? ((hostname, o) => dns.lookup(hostname, o));
  let timer: ReturnType<typeof setTimeout> | undefined;
  let records: Array<{ address: string; family: number }>;
  try {
    records = await Promise.race([
      lookup(candidate, { all: true }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(httpError('SMTP hostname DNS lookup timed out', 400)),
          timeoutMs,
        );
      }),
    ]);
  } catch (err) {
    if (err && typeof err === 'object' && 'status' in err) throw err;
    throw httpError(`Could not resolve SMTP host "${candidate}"`, 400);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }

  if (!Array.isArray(records) || records.length === 0) {
    throw httpError(`SMTP host "${candidate}" resolved to no IP addresses`, 400);
  }

  if (!allowLocal) {
    for (const rec of records) {
      if (!rec || typeof rec.address !== 'string' || isBlockedIp(rec.address)) {
        throw httpError('SMTP host resolves to a private, loopback, or reserved IP address', 400);
      }
    }
  }

  const chosen =
    records.find((rec) => rec.family === 4 || net.isIP(rec.address) === 4) ?? records[0];
  if (!chosen) throw httpError('SMTP host did not resolve to an IP address.', 400);
  const family: 4 | 6 = chosen.family === 6 || net.isIP(chosen.address) === 6 ? 6 : 4;
  return {
    originalHost: candidate,
    pinnedIp: chosen.address,
    family,
    isLiteralIp: false,
  };
}

/**
 * Maps raw SMTP / TLS / network errors into concise, user-safe diagnostics without leaking passwords, stack traces,
 * or internal IP addresses.
 *
 * @param err - Caught error from SMTP delivery or host validation.
 * @returns Sanitized human-readable message.
 */
export function sanitizeSmtpError(err: unknown): string {
  const rec = err && typeof err === 'object' ? (err as Record<string, unknown>) : null;
  const code = typeof rec?.code === 'string' ? rec.code.toUpperCase() : '';
  const responseCode = typeof rec?.responseCode === 'number' ? rec.responseCode : 0;
  const message =
    typeof rec?.message === 'string' ? rec.message : typeof err === 'string' ? err : '';

  if (
    code === 'EAUTH' ||
    responseCode === 535 ||
    responseCode === 534 ||
    /\b535\b|authentication failed|invalid login|username and password not accepted|auth/i.test(
      message,
    )
  ) {
    return 'SMTP authentication failed. Check the SMTP username and password (or app password).';
  }
  if (
    responseCode === 550 ||
    responseCode === 553 ||
    responseCode === 554 ||
    /sender address rejected|mail from|not allowed to send|unverified sender/i.test(message)
  ) {
    return 'The SMTP server rejected the sender or recipient address. Verify the From address is authorized for this account.';
  }
  if (code === 'ETIMEDOUT' || /timed out|timeout/i.test(message)) {
    return 'Connection to the SMTP server timed out. Check the host, port, and firewall rules.';
  }
  if (
    code === 'ENOTFOUND' ||
    code === 'EAI_AGAIN' ||
    /getaddrinfo|could not resolve/i.test(message)
  ) {
    return 'Could not resolve the SMTP hostname. Check the host spelling and DNS records.';
  }
  if (
    code.startsWith('ERR_TLS') ||
    code.includes('CERT') ||
    code === 'DEPTH_ZERO_SELF_SIGNED_CERT' ||
    code === 'SELF_SIGNED_CERT_IN_CHAIN' ||
    code === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' ||
    /CERT_|SELF_SIGNED|UNABLE_TO_VERIFY|ERR_TLS|STARTTLS|TLS|SSL|wrong version number|handshake/i.test(
      message,
    )
  ) {
    return 'TLS/SSL negotiation with the SMTP server failed. Verify the security mode (STARTTLS vs SMTPS) and server certificate.';
  }
  if (
    code === 'ECONNECTION' ||
    code === 'ECONNREFUSED' ||
    code === 'EHOSTUNREACH' ||
    code === 'ENETUNREACH'
  ) {
    return 'Could not connect to the SMTP server. Verify the host, port, and security mode.';
  }
  if (code === 'ESOCKET' || code === 'ECONNRESET' || code === 'EPIPE') {
    return 'The SMTP connection closed unexpectedly. Verify the port and security mode (STARTTLS vs SMTPS).';
  }
  if (typeof rec?.status === 'number' && rec.status >= 400 && rec.status < 500 && message) {
    return message.slice(0, 240);
  }
  return 'SMTP delivery failed. Verify your SMTP host, port, security mode, and credentials.';
}

/**
 * Delivers one message through a gate's BYO SMTP server using a fresh non-pooled transport pinned to a freshly
 * resolved safe IP address (closing DNS-rebinding TOCTOU) and always closes the transport afterwards.
 *
 * @param smtp - Decrypted gate SMTP configuration.
 * @param message - Outbound message payload.
 * @param [opts] - SSRF/DNS lookup and optional transport factory overrides.
 */
export async function sendViaGateSmtp(
  smtp: GateSmtpRuntimeConfig,
  message: GateSmtpMessage,
  opts: GateEmailSendOptions = {},
): Promise<void> {
  if (!ALLOWED_SMTP_PORTS.has(smtp.port)) {
    throw httpError(`SMTP port ${smtp.port} is not allowed`, 400);
  }
  const resolved = await resolveSafeSmtpHost(smtp.host, opts);
  const createTransport = opts.createTransport ?? nodemailer.createTransport;
  const transport = createTransport({
    host: resolved.pinnedIp,
    port: smtp.port,
    secure: smtp.security === 'smtps',
    requireTLS: smtp.security === 'starttls',
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 15_000,
    dnsTimeout: 10_000,
    ...(!resolved.isLiteralIp
      ? {
          servername: resolved.originalHost,
          tls: { servername: resolved.originalHost, minVersion: 'TLSv1.2' },
        }
      : {
          tls: { minVersion: 'TLSv1.2' },
        }),
    ...(smtp.username && { auth: { user: smtp.username, pass: smtp.password } }),
  });
  try {
    await transport.sendMail(message);
  } catch (err) {
    // eslint-disable-next-line preserve-caught-error -- omits raw cause to avoid leaking credentials/host details
    throw new Error(sanitizeSmtpError(err));
  } finally {
    transport.close();
  }
}

function rowToPublicInfo(
  row: GateEmailRow | null,
  platformCtx: PlatformEmailContext,
): GateEmailSettingsInfo {
  const platformEmailEnabled = Boolean(platformCtx.enabled);
  const platformFromAddress = extractEmailAddress(platformCtx.from);
  if (!row) {
    return {
      mode: 'default',
      fromName: '',
      replyTo: '',
      smtp: null,
      testedAt: null,
      updatedBy: '',
      updatedAt: null,
      platformEmailEnabled,
      platformFromAddress,
      notes: [],
    };
  }
  const mode: GateEmailMode = row.mode === 'smtp' ? 'smtp' : 'default';
  const security: GateSmtpSecurity =
    row.smtp_security === 'smtps' || row.smtp_security === 'auto' ? row.smtp_security : 'starttls';
  const hasStoredSmtp = Boolean(
    row.smtp_host || row.from_address || row.smtp_user || row.smtp_password,
  );
  const notes: DormantNote[] =
    mode === 'default' && hasStoredSmtp
      ? [
          {
            scope: 'email',
            code: 'MODE_INACTIVE',
            key: 'smtp',
            label: 'Custom SMTP',
            message:
              'Saved custom SMTP settings are paused while Platform default is active. Use Reset to remove them.',
          },
        ]
      : [];
  return {
    mode,
    fromName: row.from_name || '',
    replyTo: row.reply_to || '',
    smtp:
      mode === 'smtp' || hasStoredSmtp
        ? {
            host: row.smtp_host || '',
            port: Number(row.smtp_port) || 587,
            security,
            username: row.smtp_user || '',
            hasPassword: Boolean(row.smtp_password),
            fromAddress: row.from_address || '',
          }
        : null,
    testedAt: isoOrNull(row.tested_at),
    updatedBy: row.updated_by || '',
    updatedAt: isoOrNull(row.updated_at),
    platformEmailEnabled,
    platformFromAddress,
    notes,
  };
}

/**
 * Returns the public per-gate outbound email settings for `phone` (never exposes `smtp_password`).
 *
 * @param store - Database store handle.
 * @param phone - Gate system phone number.
 * @param platformCtx - Platform-wide email status and `from` address.
 * @returns Public gate email settings object.
 */
export async function getGateEmailSettings(
  store: Store,
  phone: string,
  platformCtx: PlatformEmailContext,
): Promise<GateEmailSettingsInfo> {
  const phoneKey = phoneDigits(phone);
  const row = phoneKey
    ? await one<GateEmailRow>(
        store,
        `SELECT phone, mode, from_name, reply_to, smtp_host, smtp_port, smtp_security,
              smtp_user, smtp_password, from_address, tested_at, updated_by, updated_at
       FROM gate_email_settings WHERE phone = $1`,
        [phoneKey],
      )
    : null;
  return rowToPublicInfo(row ?? null, platformCtx);
}

/**
 * Returns the full runtime outbound email config for `phone` with decrypted `smtp_password`, or `null` when no row
 * exists for the gate.
 *
 * @param store - Database store handle.
 * @param phone - Gate system phone number.
 * @returns Runtime email settings or `null`.
 */
export async function getGateEmailSettingsRuntime(
  store: Store,
  phone: string,
): Promise<GateEmailRuntimeConfig | null> {
  const phoneKey = phoneDigits(phone);
  if (!phoneKey) return null;
  const row = await one<GateEmailRow>(
    store,
    `SELECT phone, mode, from_name, reply_to, smtp_host, smtp_port, smtp_security,
            smtp_user, smtp_password, from_address, tested_at, updated_by, updated_at
     FROM gate_email_settings WHERE phone = $1`,
    [phoneKey],
  );
  if (!row) return null;
  const mode: GateEmailMode = row.mode === 'smtp' ? 'smtp' : 'default';
  const security: GateSmtpSecurity =
    row.smtp_security === 'smtps' || row.smtp_security === 'auto' ? row.smtp_security : 'starttls';
  const smtp: GateSmtpRuntimeConfig | null =
    mode === 'smtp' && row.smtp_host && row.from_address
      ? {
          host: row.smtp_host,
          port: Number(row.smtp_port) || 587,
          security,
          username: row.smtp_user || '',
          password: row.smtp_password ? decrypt(store, row.smtp_password) : '',
          fromAddress: row.from_address,
        }
      : null;
  return {
    mode,
    fromName: row.from_name || '',
    replyTo: row.reply_to || '',
    smtp,
    testedAt: isoOrNull(row.tested_at),
    updatedBy: row.updated_by || '',
    updatedAt: isoOrNull(row.updated_at),
  };
}

/**
 * Returns `true` if the specified gate has an active BYO SMTP configuration.
 *
 * @param store - Database store handle.
 * @param phone - Gate system phone number.
 * @returns `true` when BYO SMTP is configured for this gate.
 */
export async function hasGateSmtp(store: Store, phone: string): Promise<boolean> {
  const phoneKey = phoneDigits(phone);
  if (!phoneKey) return false;
  const row = await one<{ ok: number }>(
    store,
    `SELECT 1 AS ok FROM gate_email_settings
     WHERE phone = $1 AND mode = 'smtp' AND smtp_host <> '' AND from_address <> ''`,
    [phoneKey],
  );
  return Boolean(row);
}

/**
 * Returns `true` if any managed gate has an active BYO SMTP configuration (used by the outbox runner when platform
 * email is disabled).
 *
 * @param store - Database store handle.
 * @returns `true` if at least one gate has BYO SMTP configured.
 */
export async function hasAnyGateSmtp(store: Store): Promise<boolean> {
  const row = await one<{ ok: number }>(
    store,
    `SELECT 1 AS ok FROM gate_email_settings
     WHERE mode = 'smtp' AND smtp_host <> '' AND from_address <> '' LIMIT 1`,
  );
  return Boolean(row);
}

/**
 * Validates and saves per-gate outbound email settings (`default` or `smtp`), enforcing SSRF/DNS validation,
 * port allowlisting, header-injection checks, and anti-exfiltration password preservation rules.
 *
 * @param store - Database store handle.
 * @param phone - Gate system phone number.
 * @param input - Request body object.
 * @param updatedBy - Authenticated admin username.
 * @param platformCtx - Platform-wide email status and `from` address.
 * @param [opts] - SSRF and DNS lookup options.
 * @returns Updated public gate email settings.
 * @throws HTTP 400 error on validation failure.
 */
export async function upsertGateEmailSettings(
  store: Store,
  phone: string,
  input: unknown,
  updatedBy: string,
  platformCtx: PlatformEmailContext,
  opts: ResolveSafeSmtpHostOptions = {},
): Promise<GateEmailSettingsInfo> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw httpError('Email settings body must be a JSON object', 400);
  }
  const body = input as Record<string, unknown>;
  const phoneKey = phoneDigits(phone);
  if (!phoneKey) throw httpError('Invalid gate phone number', 400);

  if (body.mode !== 'default' && body.mode !== 'smtp') {
    throw httpError('mode must be "default" or "smtp"', 400);
  }
  const mode: GateEmailMode = body.mode;

  let fromName = '';
  if (body.fromName !== undefined && body.fromName !== null) {
    if (typeof body.fromName !== 'string') throw httpError('fromName must be a string', 400);
    assertNoControlChars(body.fromName, 'From display name');
    fromName = body.fromName.trim();
    if (fromName.length > MAX_FROM_NAME_LEN) {
      throw httpError(`From display name must be at most ${MAX_FROM_NAME_LEN} characters`, 400);
    }
  }

  const replyTo = validateSingleEmail(body.replyTo, 'Reply-To address', false);

  // Validate SMTP fields and resolve DNS before opening the database transaction.
  let parsedSmtp: {
    host: string;
    port: number;
    security: GateSmtpSecurity;
    fromAddress: string;
    username: string;
    rawPassword: string;
  } | null = null;

  if (mode === 'smtp') {
    if (!body.smtp || typeof body.smtp !== 'object' || Array.isArray(body.smtp)) {
      throw httpError('smtp configuration object is required when mode is "smtp"', 400);
    }
    const smtp = body.smtp as Record<string, unknown>;

    if (typeof smtp.host !== 'string') throw httpError('SMTP host is required', 400);
    assertNoHeaderInjection(smtp.host, 'SMTP host');
    const resolved = await resolveSafeSmtpHost(smtp.host, opts);

    if (
      typeof smtp.port !== 'number' ||
      !Number.isInteger(smtp.port) ||
      !ALLOWED_SMTP_PORTS.has(smtp.port)
    ) {
      throw httpError('SMTP port must be one of: 25, 465, 587, 2525', 400);
    }

    if (
      typeof smtp.security !== 'string' ||
      !SMTP_SECURITIES.has(smtp.security as GateSmtpSecurity)
    ) {
      throw httpError('SMTP security must be "smtps", "starttls", or "auto"', 400);
    }

    const fromAddress = validateSingleEmail(smtp.fromAddress, 'SMTP From address', true);

    let username = '';
    if (smtp.username !== undefined && smtp.username !== null) {
      if (typeof smtp.username !== 'string') throw httpError('SMTP username must be a string', 400);
      assertNoControlChars(smtp.username, 'SMTP username');
      username = smtp.username.trim();
      if (username.length > MAX_SMTP_USER_LEN) {
        throw httpError(`SMTP username must be at most ${MAX_SMTP_USER_LEN} characters`, 400);
      }
    }

    let rawPassword = '';
    if (smtp.password !== undefined && smtp.password !== null) {
      if (typeof smtp.password !== 'string') throw httpError('SMTP password must be a string', 400);
      assertNoHeaderInjection(smtp.password, 'SMTP password');
      if (smtp.password.length > MAX_SMTP_PASSWORD_LEN) {
        throw httpError(`SMTP password must be at most ${MAX_SMTP_PASSWORD_LEN} characters`, 400);
      }
      rawPassword = smtp.password;
    }

    parsedSmtp = {
      host: resolved.originalHost,
      port: smtp.port,
      security: smtp.security as GateSmtpSecurity,
      fromAddress,
      username,
      rawPassword,
    };
  }

  return transaction(store, async (tx) => {
    const parent = await one<{ ok: number }>(
      tx,
      'SELECT 1 AS ok FROM managed_gates WHERE phone = $1 FOR UPDATE',
      [phoneKey],
    );
    if (!parent) throw httpError('Gate not found', 404);

    const existing = await one<GateEmailRow>(
      tx,
      `SELECT phone, mode, from_name, reply_to, smtp_host, smtp_port, smtp_security,
              smtp_user, smtp_password, from_address, tested_at, updated_by, updated_at
       FROM gate_email_settings WHERE phone = $1`,
      [phoneKey],
    );

    let smtpHost = '';
    let smtpPort = 587;
    let smtpSecurity: GateSmtpSecurity = 'starttls';
    let smtpUser = '';
    let smtpPassword = '';
    let fromAddress = '';
    let nextTestedAt: string | null;

    if (!parsedSmtp) {
      if (existing) {
        // Preserve paused custom SMTP columns until explicit Reset (DELETE /email).
        smtpHost = existing.smtp_host || '';
        smtpPort = Number(existing.smtp_port) || 587;
        smtpSecurity =
          existing.smtp_security === 'smtps' || existing.smtp_security === 'auto'
            ? existing.smtp_security
            : 'starttls';
        smtpUser = existing.smtp_user || '';
        smtpPassword = existing.smtp_password || '';
        fromAddress = existing.from_address || '';
      }
      nextTestedAt = existing && existing.mode === 'default' ? isoOrNull(existing.tested_at) : null;
    } else {
      smtpHost = parsedSmtp.host;
      smtpPort = parsedSmtp.port;
      smtpSecurity = parsedSmtp.security;
      smtpUser = parsedSmtp.username;
      fromAddress = parsedSmtp.fromAddress;

      let passwordChanged: boolean;
      if (!smtpUser) {
        // Unauthenticated relay: clear any previously saved password.
        smtpPassword = '';
        passwordChanged = Boolean(existing?.smtp_password);
      } else if (parsedSmtp.rawPassword.length > 0) {
        smtpPassword = encrypt(tx, parsedSmtp.rawPassword);
        passwordChanged = true;
      } else {
        // Anti-exfiltration rule: only reuse the stored encrypted password when host, port, security, AND username are unchanged.
        const canPreserve = Boolean(
          existing &&
          existing.smtp_password &&
          existing.smtp_host === smtpHost &&
          Number(existing.smtp_port) === smtpPort &&
          existing.smtp_security === smtpSecurity &&
          existing.smtp_user === smtpUser,
        );
        if (!canPreserve) {
          throw httpError(
            'Enter the SMTP password when setting up or changing the SMTP host, port, security mode, or username.',
            400,
          );
        }
        if (!existing) throw httpError('Existing SMTP settings not found.', 409);
        smtpPassword = existing.smtp_password;
        passwordChanged = false;
      }

      const transportChanged =
        !existing ||
        existing.mode !== 'smtp' ||
        existing.smtp_host !== smtpHost ||
        Number(existing.smtp_port) !== smtpPort ||
        existing.smtp_security !== smtpSecurity ||
        existing.smtp_user !== smtpUser ||
        passwordChanged ||
        existing.from_address !== fromAddress;
      nextTestedAt = transportChanged ? null : isoOrNull(existing.tested_at);
    }

    await run(
      tx,
      `INSERT INTO gate_email_settings (
         phone, mode, from_name, reply_to, smtp_host, smtp_port, smtp_security,
         smtp_user, smtp_password, from_address, tested_at, updated_by, updated_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, now())
       ON CONFLICT (phone) DO UPDATE SET
         mode = EXCLUDED.mode,
         from_name = EXCLUDED.from_name,
         reply_to = EXCLUDED.reply_to,
         smtp_host = EXCLUDED.smtp_host,
         smtp_port = EXCLUDED.smtp_port,
         smtp_security = EXCLUDED.smtp_security,
         smtp_user = EXCLUDED.smtp_user,
         smtp_password = EXCLUDED.smtp_password,
         from_address = EXCLUDED.from_address,
         tested_at = EXCLUDED.tested_at,
         updated_by = EXCLUDED.updated_by,
         updated_at = now()`,
      [
        phoneKey,
        mode,
        fromName,
        replyTo,
        smtpHost,
        smtpPort,
        smtpSecurity,
        smtpUser,
        smtpPassword,
        fromAddress,
        nextTestedAt,
        updatedBy,
      ],
    );

    return getGateEmailSettings(tx, phoneKey, platformCtx);
  });
}

/**
 * Deletes a gate's custom email settings row, reverting the gate to platform defaults.
 *
 * @param store - Database store handle.
 * @param phone - Gate system phone number.
 * @param platformCtx - Platform-wide email status and `from` address.
 * @returns Whether a row was deleted and the resulting default settings object.
 */
export async function deleteGateEmailSettings(
  store: Store,
  phone: string,
  platformCtx: PlatformEmailContext,
): Promise<{ deleted: boolean; email: GateEmailSettingsInfo }> {
  const phoneKey = phoneDigits(phone);
  if (!phoneKey) return { deleted: false, email: rowToPublicInfo(null, platformCtx) };
  return transaction(store, async (tx) => {
    const parent = await one<{ ok: number }>(
      tx,
      'SELECT 1 AS ok FROM managed_gates WHERE phone = $1 FOR UPDATE',
      [phoneKey],
    );
    if (!parent) return { deleted: false, email: rowToPublicInfo(null, platformCtx) };
    const deleted =
      (await run(tx, 'DELETE FROM gate_email_settings WHERE phone = $1', [phoneKey])) > 0;
    return {
      deleted,
      email: await getGateEmailSettings(tx, phoneKey, platformCtx),
    };
  });
}

/**
 * Stamps `tested_at = now()` on a gate's email settings row (inserting a default row when none exists yet).
 *
 * @param store - Database store handle.
 * @param phone - Gate system phone number.
 * @returns ISO timestamp of the recorded test.
 */
export async function markGateEmailTested(store: Store, phone: string): Promise<string> {
  const phoneKey = phoneDigits(phone);
  return transaction(store, async (tx) => {
    const parent = await one<{ ok: number }>(
      tx,
      'SELECT 1 AS ok FROM managed_gates WHERE phone = $1 FOR UPDATE',
      [phoneKey],
    );
    if (!parent) throw httpError('Gate not found', 404);
    const row = await one<{ tested_at: string | Date }>(
      tx,
      `INSERT INTO gate_email_settings (phone, tested_at)
       VALUES ($1, now())
       ON CONFLICT (phone) DO UPDATE SET tested_at = now()
       RETURNING tested_at`,
      [phoneKey],
    );
    return isoOrNull(row?.tested_at) ?? new Date().toISOString();
  });
}

export interface SendGateTestEmailParams extends GateEmailOptions {
  mailer: Mailer | null;
  platformFrom: string;
  siteName?: string;
}

/**
 * Sends a test email using the gate's currently saved outbound email configuration (BYO SMTP or platform mailer) to
 * the authenticated admin's verified email address, updating `tested_at` on success.
 *
 * @param store - Database store handle.
 * @param phone - Gate system phone number.
 * @param recipientEmail - Authenticated admin's verified email address.
 * @param params - Runtime mailer, platform From address, optional site name, and test overrides.
 * @returns Test delivery outcome.
 */
export async function sendGateTestEmail(
  store: Store,
  phone: string,
  recipientEmail: string,
  params: SendGateTestEmailParams,
): Promise<GateEmailTestResult> {
  const to = validateSingleEmail(recipientEmail, 'Recipient email address', true);
  const runtime = await getGateEmailSettingsRuntime(store, phone);
  const mode: GateEmailMode = runtime?.mode === 'smtp' && runtime.smtp ? 'smtp' : 'default';
  const cleanSiteName = (params.siteName || '').replace(CONTROL_CHAR_RE, '').trim();
  const brandName = runtime?.fromName || cleanSiteName || 'DoorKing Gate Manager';
  const gateLabel = cleanSiteName
    ? `${cleanSiteName} (${phoneDigits(phone)})`
    : `Gate ${phoneDigits(phone)}`;
  const replyTo = runtime?.replyTo || '';

  const modeDescription =
    mode === 'smtp' && runtime?.smtp
      ? `Custom SMTP (${runtime.smtp.host}:${runtime.smtp.port}, ${runtime.smtp.security.toUpperCase()})`
      : 'Platform default mail server';

  const logo = await getGateLogoByPhone(store, phone);
  const hasInlineLogo = Boolean(logo && (logo.mime === 'image/png' || logo.mime === 'image/jpeg'));
  const attachments: EmailAttachment[] | undefined =
    hasInlineLogo && logo
      ? [
          {
            filename: logo.mime === 'image/png' ? 'gate-logo.png' : 'gate-logo.jpg',
            content: logo.bytes,
            contentType: logo.mime,
            cid: 'gate-logo',
            contentDisposition: 'inline',
          },
        ]
      : undefined;

  const subject = `${brandName}: Test outbound email`;
  const textLines = [
    `This is a test email from DoorKing Gate Manager for ${gateLabel}.`,
    '',
    `Delivery mode: ${modeDescription}`,
    ...(replyTo ? [`Reply-To: ${replyTo}`] : []),
    '',
    'If you received this message, outbound email for this gate is working.',
  ];
  const text = textLines.join('\n');
  const html = renderHtmlEmail({
    title: 'Test outbound email',
    preheader: `Outbound email test for ${gateLabel}`,
    brandName,
    ...(hasInlineLogo && logo
      ? { logoCid: 'gate-logo', logoMode: logo.logoMode, logoIsBanner: logo.isBanner }
      : {}),
    paragraphs: [
      `This is a test email from DoorKing Gate Manager for ${gateLabel}.`,
      'If you received this message, outbound email for this gate is working.',
    ],
    items: {
      heading: 'Delivery configuration',
      list: [
        { label: 'Delivery mode', text: modeDescription },
        ...(replyTo ? [{ label: 'Reply-To', text: replyTo }] : []),
      ],
    },
  });

  if (mode === 'smtp' && runtime?.smtp) {
    try {
      const fromHeader = formatFromHeader(brandName, runtime.smtp.fromAddress);
      const deliver = params.sendGateSmtp ?? ((cfg, msg) => sendViaGateSmtp(cfg, msg, params));
      await deliver(runtime.smtp, {
        from: fromHeader,
        ...(replyTo && { replyTo }),
        to,
        subject,
        text,
        html,
        ...(attachments && { attachments }),
      });
      const testedAt = await markGateEmailTested(store, phone);
      return { ok: true, mode: 'smtp', sentTo: to, testedAt };
    } catch (err) {
      return { ok: false, mode: 'smtp', error: sanitizeSmtpError(err) };
    }
  }

  if (!params.mailer) {
    return {
      ok: false,
      mode: 'default',
      error:
        'Platform email is not configured on this server. Configure a custom SMTP server or ask your server administrator.',
    };
  }

  try {
    const platformAddr = extractEmailAddress(params.platformFrom);
    const displayName = runtime?.fromName || cleanSiteName;
    const fromHeader =
      displayName && platformAddr
        ? formatFromHeader(displayName, platformAddr)
        : params.platformFrom;
    await params.mailer.sendMail({
      from: fromHeader,
      ...(replyTo && { replyTo }),
      to,
      subject,
      text,
      html,
      ...(attachments && { attachments }),
    });
    const testedAt = await markGateEmailTested(store, phone);
    return { ok: true, mode: 'default', sentTo: to, testedAt };
  } catch (err) {
    return { ok: false, mode: 'default', error: sanitizeSmtpError(err) };
  }
}
