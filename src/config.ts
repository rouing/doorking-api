/**
 * @module src/config
 *
 * Server settings: config.json (by default in the project folder; --config or DOORKING_CONFIG for another path),
 * over the built-in defaults, validated with Zod. Environment variables and command-line flags override the file.
 * The file holds the database password, so it must be readable by its owner only (chmod 600), like the encryption
 * key next to it (paths.keyFile). Relative paths in the file are relative to the file's folder.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import ipaddr from 'ipaddr.js';
import { z } from 'zod';
import { DEFAULT_URL } from './dks-cloud.ts';
import { CONN_TYPE_META, GATE_DEFAULTS } from './gate-pull.ts';
import { isLoopbackHost } from './net-safety.ts';
import { DEFAULT_ALLOWED_PORTS } from './transports/link-target.ts';
import type { ConnType, SocialProviderKind } from './types.ts';
import type { Series30Timing } from '@rouing/doorking-protocol/series30';

/** Per-grid-read inactivity timeout sent to `POST /operations`. */
export const DEFAULT_CLOUD_GRID_READ_TIMEOUT_MS = 180_000;
/** Per-step inactivity timeout sent to `POST /operations/:id/apply`. */
export const DEFAULT_CLOUD_APPLY_STEP_TIMEOUT_MS = 60_000;
/** Per-owner inactivity timeout sent to `POST /operations/:id/card-notes`. */
export const DEFAULT_CLOUD_CARD_NOTES_OWNER_TIMEOUT_MS = 30_000;
export const DEFAULT_CLOUD_TRIGGER_TIMEOUT_MS = 60_000;
/** Safety margin added for a slow poll in API-granted lease windows. */
export const DEFAULT_CLOUD_LEASE_FENCE_MARGIN_MS = 10_000;
const MIN_CLOUD_TIMEOUT_MS = 1_000;
const MAX_CLOUD_TIMEOUT_MS = 1_800_000;
const CLOUD_SIDECAR_TOKEN_RE = /^[0-9a-fA-F]{64}$/;
const SINGLE_LABEL_CHARS_RE = /^[a-z0-9-]+$/i;
const NUMERIC_OR_HEX_HOST_RE = /^(?:0x[0-9a-f]+|\d+)$/i;
const RAW_HTTP_HOST_RE = /^http:\/\/([^/?#:]+)/i;
const URL_AUTHORITY_AT_RE = /^https?:\/\/[^/?#]*@/;
const POSITIVE_INT_RE = /^\d+$/;

/**
 * Opt-in DK Cloud web sidecar settings. Fails closed (`enabled: false`, empty URL and token)
 * unless `sidecarUrl`, 64-hex `sidecarToken`, and all timeout settings are valid.
 */
export interface CloudWebConfig {
  enabled: boolean;
  sidecarUrl: string;
  sidecarToken: string;
  gridReadTimeoutMs: number;
  applyStepTimeoutMs: number;
  cardNotesOwnerTimeoutMs: number;
  triggerTimeoutMs: number;
}

/** Staged cloud operation phases that carry a sidecar `deadlineAt` and DB `account_fence_until`. */
export type CloudDeadlinePhase = 'preflight' | 'applying' | 'transmit_pending' | 'transmitting';

/** Account-level fence deadline returned for `preflight` and `applying` phases. */
export interface CloudFenceDeadline {
  accountFenceUntil: Date;
}

/** Phase deadline pair returned for `transmit_pending` and `transmitting` phases. */
export interface CloudPhaseDeadlines extends CloudFenceDeadline {
  deadlineAt: Date;
}

/**
 * Single grant window used by every DK Cloud phase (`preflight`, `card-notes`, `apply`):
 * `largest = max(gridReadTimeoutMs, applyStepTimeoutMs, cardNotesOwnerTimeoutMs)`,
 * grants `2 * largest + margin`, and renews when less than `largest + margin` remains.
 */
export function computeLeaseGrantWindow(
  cloudWeb: Pick<
    CloudWebConfig,
    'gridReadTimeoutMs' | 'applyStepTimeoutMs' | 'cardNotesOwnerTimeoutMs'
  >,
): { largestItemMs: number; renewThresholdMs: number; grantDurationMs: number } {
  const largestItemMs = Math.max(
    cloudWeb.gridReadTimeoutMs,
    cloudWeb.applyStepTimeoutMs,
    cloudWeb.cardNotesOwnerTimeoutMs,
  );
  return {
    largestItemMs,
    renewThresholdMs: largestItemMs + DEFAULT_CLOUD_LEASE_FENCE_MARGIN_MS,
    grantDurationMs: largestItemMs * 2 + DEFAULT_CLOUD_LEASE_FENCE_MARGIN_MS,
  };
}

/**
 * Computes `account_fence_until` for a cloud operation phase per §2.5.3, plus `deadlineAt`
 * only for `transmit_pending` / `transmitting`.
 * `preflight` and `applying` share {@link computeLeaseGrantWindow}; transmit phases fence
 * until at least `deadlineAt + CONN_TYPE_META[connType].sessionTimeoutMinutes`.
 */
export function computeCloudPhaseDeadlines(
  cloudWeb: Pick<
    CloudWebConfig,
    'gridReadTimeoutMs' | 'applyStepTimeoutMs' | 'cardNotesOwnerTimeoutMs' | 'triggerTimeoutMs'
  >,
  phase: 'preflight' | 'applying',
  connType: ConnType,
  nowMs?: number,
): CloudFenceDeadline;
export function computeCloudPhaseDeadlines(
  cloudWeb: Pick<
    CloudWebConfig,
    'gridReadTimeoutMs' | 'applyStepTimeoutMs' | 'cardNotesOwnerTimeoutMs' | 'triggerTimeoutMs'
  >,
  phase: 'transmit_pending' | 'transmitting',
  connType: ConnType,
  nowMs?: number,
): CloudPhaseDeadlines;
export function computeCloudPhaseDeadlines(
  cloudWeb: Pick<
    CloudWebConfig,
    'gridReadTimeoutMs' | 'applyStepTimeoutMs' | 'cardNotesOwnerTimeoutMs' | 'triggerTimeoutMs'
  >,
  phase: CloudDeadlinePhase,
  connType: ConnType,
  nowMs = Date.now(),
): CloudFenceDeadline | CloudPhaseDeadlines {
  const { grantDurationMs } = computeLeaseGrantWindow(cloudWeb);
  if (phase === 'preflight' || phase === 'applying') {
    return { accountFenceUntil: new Date(nowMs + grantDurationMs) };
  }
  const deadlineMs = nowMs + cloudWeb.triggerTimeoutMs;
  const sessionMs = CONN_TYPE_META[connType].sessionTimeoutMinutes * 60_000;
  return {
    deadlineAt: new Date(deadlineMs),
    accountFenceUntil: new Date(Math.max(deadlineMs + sessionMs, nowMs + grantDurationMs)),
  };
}

interface DatabaseConfig {
  url: string; // a full postgres:// URL; when set, host/port/name/user/password are not used
  host: string;
  port: number;
  name: string;
  user: string;
  password: string;
  poolSize: number;
  testName: string; // database the tests use (one throwaway schema per test), same login
}
/**
 * A single sign-on provider (OpenID Connect: Entra ID, Google Workspace, Okta, …). id: in its redirect address
 * (/api/sso/<id>/callback); name: on the "Sign in with …" button. allowedDomains: email domains whose accounts may be
 * matched by email, linked or created ([] = none matched by email: only invitations and linking from User Settings).
 * autoCreate: unknown people from allowedDomains get an account (no gate access). passwords: false = accounts linked
 * to this provider can't sign in with a password. maxAgeHours: refuse sign-ins whose authentication at the provider
 * (auth_time) is older than this (0 = no limit).
 */
export type StaffGateRole = 'admin' | 'editor' | 'readonly';
export interface SsoRoleMap {
  /** ID token claim holding group/role names (default `'groups'`). */
  claim?: string;
  /** Group/role name -> `"admin" | "editor" | "readonly"` (applies ONLY to `scopePhone`). */
  map: Record<string, StaffGateRole>;
}
export interface SsoProvider {
  id: string;
  name: string;
  issuer: string;
  clientId: string;
  clientSecret: string;
  allowedDomains: string[];
  autoCreate: boolean;
  passwords: boolean;
  maxAgeHours: number;
  strongAcrs?: string[];
  roleMap?: SsoRoleMap;
  /** Gate phone digits this per-gate DB SSO provider is scoped to. */
  scopePhone: string;
  /** Whether to show on the unauthenticated login page (default false). */
  showOnLogin?: boolean;
  /** Whether native Google ID token / Credential Manager sign-in is enabled (default false). */
  nativeGoogle?: boolean;
  /** Auto-assign as optional SSO when creating new staff users on this gate. */
  defaultForNew?: boolean;
}
export interface SocialProviderConfig {
  id: string;
  kind: SocialProviderKind;
  name: string;
  clientId: string;
  clientSecret: string;
  tenant?: 'consumers' | 'common';
  teamId?: string;
  keyId?: string;
  privateKey?: string;
  privateKeyPath?: string;
  graphVersion?: string;
  pkce: boolean;
  allowEmailAutoLink: boolean;
  nativeGoogle?: boolean;
}
export interface SocialLoginConfig {
  enabled: boolean;
  providers: SocialProviderConfig[];
}
export interface AlexaConfig {
  clientId?: string;
  clientSecret?: string;
  redirectUris?: string[];
  lwaClientId?: string;
  lwaClientSecret?: string;
}
export interface CustomDomainsConfig {
  enabled: boolean;
  cnameTarget: string;
  aTargets: string[];
  requireTxt: boolean;
}
/** Direct (non-DKS-Cloud) gate links: Series-30 raw stream over TCP (e.g. a 1830-185) or a local RS-232 port. Off by default. */
export interface TransportsConfig {
  network: {
    enabled: boolean;
    allowPrivateIps: boolean;
    allowedCidrs: string[];
    allowedPorts: number[];
  };
  serial: { enabled: boolean; allowedDevices: string[] };
  bridge: {
    enabled: boolean;
    timing: Partial<Series30Timing>;
    creditWindowBytes: number;
    radioQueries: boolean;
  };
}
export interface ServerConfig {
  file: string | null; // the config file read, or null when there was none
  server: {
    host: string;
    port: number;
    publicHost: string;
    internalHosts: string[];
    customDomains: CustomDomainsConfig;
    trustProxy: boolean;
  };
  paths: { media: string; logs: string; keyFile: string }; // absolute
  database: DatabaseConfig;
  /** sendOldStamp: send the last pull's download stamps as OldSendStamp and write new ones on DKS Cloud sends. */
  dks: { url: string; enable1812Writes: boolean; sendOldStamp: boolean };
  /** stepUpMinutes: how long a passkey confirmation covers the sensitive actions (see STEP_UP in requests.ts). */
  security: {
    sessionIdleMinutes: number;
    sessionMaxHours: number;
    nativeSessionIdleDays: number;
    nativeSessionMaxDays: number;
    maxFailedSignIns: number;
    signInWindowMinutes: number;
    stepUpMinutes: number;
  };
  schedules: { checkSeconds: number };
  cameras: { ffmpeg: string; tidyMinutes: number }; // ffmpeg: '' = tools/bin, else ffmpeg on the PATH; a path is absolute
  /**
   * SMTP for account emails and gate alerts; host '' = email off. security: 'starttls' (port 587), 'tls' (465) or
   * 'none'. appUrl: the address links in emails point to ('' = https://<server.publicHost>).
   */
  email: {
    host: string;
    port: number;
    security: string;
    user: string;
    password: string;
    from: string;
    appUrl: string;
  };
  /** Optional VAPID keys for Web Push and optional Firebase Service Account JSON path for Android FCM HTTP v1. */
  push: {
    vapidPublicKey: string;
    vapidPrivateKey: string;
    subject: string;
    fcmServiceAccountPath: string;
  };
  /** Optional native Android app verification (`/.well-known/assetlinks.json`, WebAuthn `android:apk-key-hash:` origins, and `/download` APK path). */
  android: { packageName: string; sha256CertFingerprints: string[]; apkPath: string };
  /** Optional public app store and download URLs surfaced on `/api/session` and in welcome emails. */
  apps: { androidPlayUrl: string; windowsStoreUrl: string; windowsDownloadUrl: string };
  /** Server-wide consumer OAuth/OIDC social login configuration for Resident Portal users. */
  socialLogin: SocialLoginConfig;
  /** Optional Alexa Smart Home v3 OAuth 2.0 Account Linking and LWA Event Gateway settings. */
  alexa?: AlexaConfig;
  /** Opt-in DK Cloud web sidecar settings (fails closed when missing or invalid). */
  cloudWeb: CloudWebConfig;
  transports: TransportsConfig;
  gateDefaults: typeof GATE_DEFAULTS;
}

const ROOT = path.join(import.meta.dirname, '..');
const CONFIG_FILE = path.join(ROOT, 'config.json');

function fail(msg: string): never {
  throw new Error(msg);
}
const textField = (def: string) => z.string({ error: 'must be text (in quotes)' }).default(def);
const intRange = (min: number, max: number, def: number) =>
  z
    .int({ error: `must be a whole number from ${min} to ${max}` })
    .min(min, { error: `must be a whole number from ${min} to ${max}` })
    .max(max, { error: `must be a whole number from ${min} to ${max}` })
    .default(def);

const objError = { error: 'must be an object' };

const SOCIAL_PROVIDER_KINDS = ['google', 'microsoft', 'apple', 'facebook', 'linkedin'] as const;
const SOCIAL_DEFAULT_NAMES: Record<SocialProviderKind, string> = {
  google: 'Google',
  microsoft: 'Microsoft',
  apple: 'Apple',
  facebook: 'Facebook',
  linkedin: 'LinkedIn',
};

const SocialProviderSchema = z.strictObject(
  {
    id: z
      .string({ error: 'must be text (in quotes)' })
      .trim()
      .regex(/^[a-z0-9][a-z0-9_-]{0,31}$/, {
        error:
          'must be 1-32 lowercase letters, digits, underscores, or hyphens starting with a letter or digit',
      }),
    kind: z.enum(SOCIAL_PROVIDER_KINDS, {
      error: 'must be one of google, microsoft, apple, facebook, linkedin',
    }),
    name: z.string({ error: 'must be text (in quotes)' }).trim().optional(),
    clientId: z
      .string({ error: 'must be text (in quotes)' })
      .trim()
      .min(1, { error: 'must not be empty' }),
    clientSecret: z.string({ error: 'must be text (in quotes)' }).default(''),
    tenant: z
      .enum(['consumers', 'common'], { error: 'must be "consumers" or "common"' })
      .optional(),
    teamId: z.string({ error: 'must be text (in quotes)' }).trim().optional(),
    keyId: z.string({ error: 'must be text (in quotes)' }).trim().optional(),
    privateKey: z.string({ error: 'must be text (in quotes)' }).optional(),
    privateKeyPath: z.string({ error: 'must be text (in quotes)' }).trim().optional(),
    graphVersion: z
      .string({ error: 'must be text (in quotes)' })
      .trim()
      .regex(/^v\d+\.\d+$/, {
        error: 'must match "v<major>.<minor>" (e.g. "v24.0")',
      })
      .optional(),
    pkce: z.boolean({ error: 'must be true or false' }).optional(),
    allowEmailAutoLink: z.boolean({ error: 'must be true or false' }).optional(),
    nativeGoogle: z.boolean({ error: 'must be true or false' }).optional(),
  },
  objError,
);

const SocialLoginSchema = z
  .strictObject(
    {
      enabled: z.boolean({ error: 'must be true or false' }).default(false),
      providers: z
        .array(SocialProviderSchema, { error: 'must be a list of social providers' })
        .default([]),
    },
    objError,
  )
  .prefault({});

const AlexaConfigSchema = z
  .strictObject(
    {
      clientId: textField(''),
      clientSecret: textField(''),
      redirectUris: z.array(textField(''), { error: 'must be a list of URLs' }).default([]),
      lwaClientId: textField(''),
      lwaClientSecret: textField(''),
    },
    objError,
  )
  .prefault({});

// Permissive field types with a transform so invalid DK Cloud settings fail closed (`enabled: false`)
// inside the single Zod parse instead of aborting boot or requiring post-parse casts.
const CloudWebSchema = z
  .strictObject(
    {
      sidecarUrl: z.unknown().optional(),
      sidecarToken: z.unknown().optional(),
      gridReadTimeoutMs: z.unknown().optional(),
      applyStepTimeoutMs: z.unknown().optional(),
      cardNotesOwnerTimeoutMs: z.unknown().optional(),
      triggerTimeoutMs: z.unknown().optional(),
    },
    objError,
  )
  .prefault({})
  .transform(finalizeCloudWeb);

const CustomDomainsSchema = z
  .strictObject(
    {
      enabled: z.boolean({ error: 'must be true or false' }).optional(),
      cnameTarget: textField(''),
      aTargets: z.array(textField('')).default([]),
      requireTxt: z.boolean({ error: 'must be true or false' }).default(true),
    },
    objError,
  )
  .prefault({});

// eslint-disable-next-line security/detect-unsafe-regex -- linear-time disjoint dot-separated package identifier segments
const ANDROID_PACKAGE_RE = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/;
// eslint-disable-next-line security/detect-unsafe-regex -- fixed-length SHA-256 hex fingerprint (exact repetition)
const SHA256_CERT_FINGERPRINT_RE = /^[0-9a-f]{2}(:[0-9a-f]{2}){31}$/i;

const ConfigSchema = z.strictObject({
  server: z
    .strictObject(
      {
        host: textField('127.0.0.1'),
        port: intRange(1, 65535, 8080),
        publicHost: textField(''),
        internalHosts: z.array(textField('')).default([]),
        customDomains: CustomDomainsSchema,
        trustProxy: z.boolean({ error: 'must be true or false' }).default(false),
      },
      objError,
    )
    .prefault({}),
  paths: z
    .strictObject(
      {
        media: textField('media'),
        logs: textField('logs'),
        keyFile: textField('doorking.key'),
      },
      objError,
    )
    .prefault({}),
  database: z
    .strictObject(
      {
        url: textField(''),
        host: textField('127.0.0.1'),
        port: intRange(1, 65535, 5432),
        name: textField('doorking'),
        user: textField('doorking'),
        password: textField(''),
        poolSize: intRange(1, 100, 20),
        testName: textField('doorking_test'),
      },
      objError,
    )
    .prefault({}),
  dks: z
    .strictObject(
      {
        url: textField(DEFAULT_URL),
        enable1812Writes: z.boolean({ error: 'must be true or false' }).default(false),
        sendOldStamp: z.boolean({ error: 'must be true or false' }).default(true),
      },
      objError,
    )
    .prefault({}),
  security: z
    .strictObject(
      {
        sessionIdleMinutes: intRange(1, 1440, 30),
        sessionMaxHours: intRange(1, 8760, 168),
        nativeSessionIdleDays: intRange(1, 365, 90),
        nativeSessionMaxDays: intRange(1, 3650, 365),
        maxFailedSignIns: intRange(1, 100, 5),
        signInWindowMinutes: intRange(1, 1440, 15),
        stepUpMinutes: intRange(5, 1440, 180),
      },
      objError,
    )
    .prefault({}),
  schedules: z
    .strictObject(
      {
        checkSeconds: intRange(5, 3600, 30),
      },
      objError,
    )
    .prefault({}),
  cameras: z
    .strictObject(
      {
        ffmpeg: textField(''),
        tidyMinutes: intRange(5, 1440, 60),
      },
      objError,
    )
    .prefault({}),
  email: z
    .strictObject(
      {
        host: textField(''),
        port: intRange(1, 65535, 587),
        security: textField('starttls'),
        user: textField(''),
        password: textField(''),
        from: textField(''),
        appUrl: textField(''),
      },
      objError,
    )
    .prefault({}),
  push: z
    .strictObject(
      {
        vapidPublicKey: textField(''),
        vapidPrivateKey: textField(''),
        subject: textField(''),
        fcmServiceAccountPath: textField(''),
      },
      objError,
    )
    .prefault({}),
  android: z
    .strictObject(
      {
        packageName: textField('').refine((value) => !value || ANDROID_PACKAGE_RE.test(value), {
          error: 'must be a valid Android applicationId such as "com.doorking.gate"',
        }),
        sha256CertFingerprints: z
          .array(
            z
              .string()
              .trim()
              .regex(SHA256_CERT_FINGERPRINT_RE, {
                error: 'must be colon-separated SHA-256 hex (32 bytes, e.g. "AA:BB:...")',
              })
              .transform((value) => value.toUpperCase()),
            { error: 'must be a list of SHA-256 certificate fingerprints' },
          )
          .default([]),
        apkPath: textField(''),
      },
      objError,
    )
    .prefault({}),
  apps: z
    .strictObject(
      {
        androidPlayUrl: textField(
          'https://play.google.com/store/apps/details?id=com.doorking.gate',
        ),
        windowsStoreUrl: textField(''),
        windowsDownloadUrl: textField('https://github.com/rouing/doorking-win/releases/latest'),
      },
      objError,
    )
    .prefault({}),
  socialLogin: SocialLoginSchema,
  alexa: AlexaConfigSchema,
  cloudWeb: CloudWebSchema,
  transports: z
    .strictObject(
      {
        network: z
          .strictObject(
            {
              enabled: z.boolean({ error: 'must be true or false' }).default(false),
              allowPrivateIps: z.boolean({ error: 'must be true or false' }).default(false),
              allowedCidrs: z
                .array(
                  z
                    .string({ error: 'must be text (in quotes)' })
                    .trim()
                    .refine((cidr) => ipaddr.isValidCIDR(cidr), {
                      error: 'must be a CIDR range such as "192.168.1.0/24"',
                    }),
                  { error: 'must be a list of CIDR ranges' },
                )
                .default([]),
              allowedPorts: z
                .array(
                  z.int({ error: 'must be a whole number from 1 to 65535' }).min(1).max(65535),
                  {
                    error: 'must be a list of TCP ports',
                  },
                )
                .default([...DEFAULT_ALLOWED_PORTS]),
            },
            objError,
          )
          .prefault({}),
        serial: z
          .strictObject(
            {
              enabled: z.boolean({ error: 'must be true or false' }).default(false),
              allowedDevices: z
                .array(z.string({ error: 'must be text (in quotes)' }).trim().min(1), {
                  error: 'must be a list of device paths',
                })
                .default([]),
            },
            objError,
          )
          .prefault({}),
        bridge: z
          .strictObject(
            {
              enabled: z.boolean({ error: 'must be true or false' }).default(false),
              timing: z
                .strictObject(
                  {
                    preFlushMs: z
                      .int({ error: 'must be a non-negative whole number' })
                      .min(0)
                      .optional(),
                    handshakeMs: z
                      .int({ error: 'must be a non-negative whole number' })
                      .min(0)
                      .optional(),
                    commMs: z
                      .int({ error: 'must be a non-negative whole number' })
                      .min(0)
                      .optional(),
                    retryTimeoutMs: z
                      .int({ error: 'must be a non-negative whole number' })
                      .min(0)
                      .optional(),
                    idleTimeoutMs: z
                      .int({ error: 'must be a non-negative whole number' })
                      .min(0)
                      .optional(),
                    relayPreFlushMs: z
                      .int({ error: 'must be a non-negative whole number' })
                      .min(0)
                      .optional(),
                    relaySetDelayMs: z
                      .int({ error: 'must be a non-negative whole number' })
                      .min(0)
                      .optional(),
                    relayResponseMs: z
                      .int({ error: 'must be a non-negative whole number' })
                      .min(0)
                      .optional(),
                    sendWireMs: z
                      .int({ error: 'must be a non-negative whole number' })
                      .min(0)
                      .optional(),
                    abortDelayMs: z
                      .int({ error: 'must be a non-negative whole number' })
                      .min(0)
                      .optional(),
                    sessionRetries: z
                      .int({ error: 'must be a non-negative whole number' })
                      .min(0)
                      .optional(),
                  },
                  objError,
                )
                .prefault({}),
              creditWindowBytes: intRange(2048, 16384, 2048),
              radioQueries: z.boolean({ error: 'must be true or false' }).default(false),
            },
            objError,
          )
          .prefault({}),
      },
      objError,
    )
    .prefault({}),
  gateDefaults: z
    .strictObject(
      {
        siteName: textField(GATE_DEFAULTS.siteName),
        memorySize: textField(GATE_DEFAULTS.memorySize),
        areaCodes: textField(GATE_DEFAULTS.areaCodes),
        modelNumber: textField(GATE_DEFAULTS.modelNumber),
        antiPassBack: textField(GATE_DEFAULTS.antiPassBack),
        interface1816: textField(GATE_DEFAULTS.interface1816),
        dialDelay: textField(GATE_DEFAULTS.dialDelay),
      },
      objError,
    )
    .prefault({}),
});

function formatPath(parts: PropertyKey[]): string {
  let out = '';
  for (const part of parts) {
    out += typeof part === 'number' ? `[${part}]` : out ? `.${String(part)}` : String(part);
  }
  return out;
}

function formatConfigError(error: z.ZodError, where: string): string {
  const issue = error.issues[0];
  if (!issue) return `${where}: invalid configuration`;
  const at = formatPath(issue.path);
  if (issue.code === 'unrecognized_keys') {
    const key = issue.keys[0];
    return at ? `${where}: unknown setting "${at}.${key}"` : `${where}: unknown section "${key}"`;
  }
  return at ? `${where}: "${at}" ${issue.message}` : `${where}: ${issue.message}`;
}

/**
 * On Linux/macOS a file holding secrets must not be readable by other users.
 *
 * @param file - File path or filename.
 */
export function checkPrivate(file: string): void {
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- server config/key path permission check
  if (process.platform === 'win32' || !fs.existsSync(file)) return;
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- server config/key path permission check
  if (fs.statSync(file).mode & 0o077)
    fail(`${file} can be read by other users. Run: chmod 600 ${file}`);
}

interface LoadOptions {
  file?: string;
  env?: NodeJS.ProcessEnv;
  args?: string[];
}

type ParsedSections = z.infer<typeof ConfigSchema>;

const parsePort = (value: string, key: string): number => {
  const port = Number(value);
  if (!Number.isInteger(port) || port < 0 || port > 65535)
    fail(`${key} must be a whole number from 0 to 65535`);
  return port;
};

const parseBool = (value: string, key: string): boolean => {
  const normalized = value.trim().toLowerCase();
  if (normalized === 'true' || normalized === '1') return true;
  if (normalized === 'false' || normalized === '0' || normalized === '') return false;
  fail(`${key} must be true or false`);
};

function readRawConfigFile(
  configFile: string,
  explicit: boolean,
): { raw: unknown; exists: boolean } {
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- explicit config file path from CLI/env
  if (!fs.existsSync(configFile)) {
    if (explicit) fail(`Config file ${configFile} not found`);
    return { raw: {}, exists: false };
  }
  let raw: unknown;
  try {
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- explicit config file path from CLI/env
    const text = fs.readFileSync(configFile, 'utf8');
    raw = JSON.parse(text);
  } catch (err) {
    fail(`${configFile} is not valid JSON: ${(err as Error).message}`);
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw))
    fail(`${configFile} must hold a JSON object`);
  checkPrivate(configFile);
  return { raw, exists: true };
}

const OVERRIDES: [
  string | null,
  string | null,
  (s: ParsedSections, v: string, k: string) => void,
  boolean?,
][] = [
  [
    'HOST',
    '--host',
    (s, v) => {
      s.server.host = v;
    },
    true,
  ],
  [
    'PORT',
    '--port',
    (s, v, k) => {
      s.server.port = parsePort(v, k);
    },
  ],
  [
    'PUBLIC_HOST',
    '--public-host',
    (s, v) => {
      s.server.publicHost = v;
    },
    true,
  ],
  [
    'INTERNAL_HOSTS',
    null,
    (s, v) => {
      s.server.internalHosts = v
        .split(',')
        .map((h) => h.trim().toLowerCase())
        .filter(Boolean);
    },
    true,
  ],
  [
    'CUSTOM_DOMAINS_ENABLED',
    null,
    (s, v, k) => {
      s.server.customDomains.enabled = parseBool(v, k);
    },
  ],
  [
    'CUSTOM_DOMAIN_CNAME_TARGET',
    null,
    (s, v) => {
      s.server.customDomains.cnameTarget = v;
    },
    true,
  ],
  [
    'PUBLIC_IP',
    null,
    (s, v) => {
      s.server.customDomains.aTargets = v
        .split(',')
        .map((ip) => ip.trim())
        .filter(Boolean);
    },
  ],
  [
    'CUSTOM_DOMAIN_A_TARGETS',
    null,
    (s, v) => {
      s.server.customDomains.aTargets = v
        .split(',')
        .map((ip) => ip.trim())
        .filter(Boolean);
    },
  ],
  [
    'CUSTOM_DOMAIN_REQUIRE_TXT',
    null,
    (s, v, k) => {
      s.server.customDomains.requireTxt = parseBool(v, k);
    },
  ],
  [
    'TRUST_PROXY',
    null,
    (s, v, k) => {
      s.server.trustProxy = parseBool(v, k);
    },
    true,
  ],
  [
    'ANDROID_PLAY_URL',
    null,
    (s, v) => {
      s.apps.androidPlayUrl = v;
    },
    true,
  ],
  [
    'WINDOWS_STORE_URL',
    null,
    (s, v) => {
      s.apps.windowsStoreUrl = v;
    },
    true,
  ],
  [
    'WINDOWS_DOWNLOAD_URL',
    null,
    (s, v) => {
      s.apps.windowsDownloadUrl = v;
    },
    true,
  ],
  [
    'MEDIA_DIR',
    '--media',
    (s, v) => {
      s.paths.media = v;
    },
  ],
  [
    'LOGS_DIR',
    '--logs',
    (s, v) => {
      s.paths.logs = v;
    },
  ],
  [
    'KEY_FILE',
    '--key-file',
    (s, v) => {
      s.paths.keyFile = v;
    },
  ],
  [
    'DATABASE_URL',
    null,
    (s, v) => {
      s.database.url = v;
    },
  ],
  [
    'PGHOST',
    null,
    (s, v) => {
      s.database.host = v;
    },
  ],
  [
    'PGPORT',
    null,
    (s, v, k) => {
      s.database.port = parsePort(v, k);
    },
  ],
  [
    'PGDATABASE',
    null,
    (s, v) => {
      s.database.name = v;
    },
  ],
  [
    'PGUSER',
    null,
    (s, v) => {
      s.database.user = v;
    },
  ],
  [
    'PGPASSWORD',
    null,
    (s, v) => {
      s.database.password = v;
    },
  ],
  [
    'DKS_URL',
    null,
    (s, v) => {
      s.dks.url = v;
    },
  ],
  [
    'DKS_ENABLE_1812_WRITES',
    null,
    (s, v, k) => {
      s.dks.enable1812Writes = parseBool(v, k);
    },
  ],
  [
    'DKS_SEND_OLD_STAMP',
    null,
    (s, v, k) => {
      s.dks.sendOldStamp = parseBool(v, k);
    },
  ],
  [
    'BRIDGE_ENABLED',
    null,
    (s, v, k) => {
      s.transports.bridge.enabled = parseBool(v, k);
    },
  ],
  [
    'FFMPEG_PATH',
    null,
    (s, v) => {
      s.cameras.ffmpeg = v;
    },
    true,
  ],
  [
    'ALEXA_CLIENT_ID',
    null,
    (s, v) => {
      s.alexa.clientId = v;
    },
  ],
  [
    'ALEXA_CLIENT_SECRET',
    null,
    (s, v) => {
      s.alexa.clientSecret = v;
    },
  ],
  [
    'ALEXA_REDIRECT_URIS',
    null,
    (s, v) => {
      s.alexa.redirectUris = v
        .split(',')
        .map((uri) => uri.trim())
        .filter(Boolean);
    },
  ],
  [
    'ALEXA_LWA_CLIENT_ID',
    null,
    (s, v) => {
      s.alexa.lwaClientId = v;
    },
  ],
  [
    'ALEXA_LWA_CLIENT_SECRET',
    null,
    (s, v) => {
      s.alexa.lwaClientSecret = v;
    },
  ],
  [
    null,
    '--site-name',
    (s, v) => {
      s.gateDefaults.siteName = v;
    },
  ],
  [
    null,
    '--memory',
    (s, v) => {
      s.gateDefaults.memorySize = v;
    },
  ],
  [
    null,
    '--area-codes',
    (s, v) => {
      s.gateDefaults.areaCodes = v;
    },
  ],
  [
    null,
    '--anti-passback',
    (s, v) => {
      s.gateDefaults.antiPassBack = v;
    },
  ],
  [
    null,
    '--interface-1816',
    (s, v) => {
      s.gateDefaults.interface1816 = v;
    },
  ],
  [
    null,
    '--model',
    (s, v) => {
      s.gateDefaults.modelNumber = v;
    },
  ],
];

function applyOverrides(sections: ParsedSections, env: NodeJS.ProcessEnv, args: string[]): void {
  const flag = (name: string): string | undefined => {
    const i = args.indexOf(name);
    return i >= 0 ? args[i + 1] : undefined;
  };
  for (const [envKey, , apply, allowEmpty] of OVERRIDES) {
    const val = envKey ? env[envKey] : undefined;
    if (envKey && val !== undefined && (allowEmpty || val)) apply(sections, val, envKey);
  }
  for (const [, flagKey, apply, allowEmpty] of OVERRIDES) {
    const val = flagKey ? flag(flagKey) : undefined;
    if (flagKey && val !== undefined && (allowEmpty || val)) apply(sections, val, flagKey);
  }
}

function finalizeConfigSections(sections: ParsedSections, configFile: string): void {
  const dir = path.dirname(configFile);
  sections.server.host = String(sections.server.host).trim();
  if (!sections.server.host) fail(`${configFile}: "server.host" must not be empty`);
  sections.server.publicHost = String(sections.server.publicHost).trim().toLowerCase();
  const seenInternal = new Set<string>();
  const internalHosts: string[] = [];
  for (const host of sections.server.internalHosts) {
    const normalized = String(host).trim().toLowerCase();
    if (!normalized || seenInternal.has(normalized)) continue;
    seenInternal.add(normalized);
    internalHosts.push(normalized);
  }
  sections.server.internalHosts = internalHosts;
  const cd = sections.server.customDomains;
  if (cd.enabled === undefined) cd.enabled = Boolean(sections.server.publicHost);
  cd.cnameTarget = String(cd.cnameTarget || sections.server.publicHost)
    .trim()
    .toLowerCase()
    .replace(/\.+$/, '');
  const seenIps = new Set<string>();
  const aTargets: string[] = [];
  for (const rawIp of cd.aTargets) {
    const trimmed = String(rawIp).trim();
    if (!trimmed) continue;
    if (!ipaddr.isValid(trimmed)) {
      fail(
        `${configFile}: "server.customDomains.aTargets" contains invalid IP address "${trimmed}"`,
      );
    }
    const normalizedIp = ipaddr.parse(trimmed).toString();
    if (seenIps.has(normalizedIp)) continue;
    seenIps.add(normalizedIp);
    aTargets.push(normalizedIp);
  }
  cd.aTargets = aTargets;
  for (const key of ['androidPlayUrl', 'windowsStoreUrl', 'windowsDownloadUrl'] as const) {
    const value = String(sections.apps[key]).trim();
    if (value) {
      let parsedUrl: URL;
      try {
        parsedUrl = new URL(value);
      } catch {
        fail(`${configFile}: "apps.${key}" must be an https:// URL`);
      }
      if (parsedUrl.protocol !== 'https:' || !value.startsWith('https://')) {
        fail(`${configFile}: "apps.${key}" must be an https:// URL`);
      }
    }
    sections.apps[key] = value;
  }
  for (const key of ['media', 'logs', 'keyFile'] as const)
    sections.paths[key] = path.resolve(dir, sections.paths[key]);
  if (!['starttls', 'tls', 'none'].includes(sections.email.security))
    fail(`${configFile}: "email.security" must be starttls, tls or none`);
  if (
    sections.email.host &&
    !/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$|<[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+>$/.test(sections.email.from)
  ) {
    fail(
      `${configFile}: "email.from" must be an address such as "DoorKing Gate Manager <gate@example.com>" when email.host is set`,
    );
  }
  sections.email.appUrl = String(
    sections.email.appUrl ||
      (sections.server.publicHost
        ? `https://${sections.server.publicHost}`
        : `http://localhost:${sections.server.port}`),
  ).replace(/\/+$/, '');
  // A path (with a folder) is relative to the config file's folder; a bare name such as "ffmpeg" is looked up on the PATH.
  if (/[\\/]/.test(sections.cameras.ffmpeg))
    sections.cameras.ffmpeg = path.resolve(dir, sections.cameras.ffmpeg);
  if (sections.android.apkPath.trim())
    sections.android.apkPath = path.resolve(dir, sections.android.apkPath.trim());
  if (sections.push.fcmServiceAccountPath.trim()) {
    sections.push.fcmServiceAccountPath = path.resolve(
      dir,
      sections.push.fcmServiceAccountPath.trim(),
    );
    checkPrivate(sections.push.fcmServiceAccountPath);
  }
  finalizeSocialLogin(sections.socialLogin, dir, configFile);
  sections.alexa.clientId = sections.alexa.clientId.trim();
  sections.alexa.clientSecret = sections.alexa.clientSecret.trim();
  sections.alexa.lwaClientId = sections.alexa.lwaClientId.trim();
  sections.alexa.lwaClientSecret = sections.alexa.lwaClientSecret.trim();
  if (sections.alexa.clientSecret && sections.alexa.clientSecret.length < 32) {
    fail(`${configFile}: "alexa.clientSecret" must be at least 32 characters`);
  }
  const seenRedirectUris = new Set<string>();
  const redirectUris: string[] = [];
  for (const [index, rawUri] of sections.alexa.redirectUris.entries()) {
    const trimmed = String(rawUri).trim();
    if (!trimmed || seenRedirectUris.has(trimmed)) continue;
    if (!isHttpsUrl(trimmed)) {
      fail(
        `${configFile}: "alexa.redirectUris[${index}]" must be a valid https:// URL without credentials or a fragment`,
      );
    }
    seenRedirectUris.add(trimmed);
    redirectUris.push(trimmed);
  }
  sections.alexa.redirectUris = redirectUris;
}

function parseCloudSidecarUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || URL_AUTHORITY_AT_RE.test(trimmed)) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.username !== '' || parsed.password !== '') return null;
  if (parsed.search !== '' || parsed.hash !== '') return null;
  const host = parsed.hostname;
  if (!host) return null;
  if (parsed.protocol === 'http:') {
    const rawHost = RAW_HTTP_HOST_RE.exec(trimmed)?.[1] ?? '';
    if (NUMERIC_OR_HEX_HOST_RE.test(rawHost)) return null;
    const allowedSingleLabel =
      host.length <= 63 &&
      SINGLE_LABEL_CHARS_RE.test(host) &&
      !host.startsWith('-') &&
      !host.endsWith('-') &&
      !NUMERIC_OR_HEX_HOST_RE.test(host);
    if (!isLoopbackHost(host) && !allowedSingleLabel) return null;
  } else if (parsed.protocol !== 'https:') {
    return null;
  }
  const pathname = parsed.pathname.replace(/\/+$/, '');
  return `${parsed.origin}${pathname}`;
}

function parseCloudTimeoutMs(raw: unknown, fallback: number): number | null {
  if (raw === undefined) return fallback;
  let value: number;
  if (typeof raw === 'number') {
    value = raw;
  } else if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!POSITIVE_INT_RE.test(trimmed)) return null;
    value = Number(trimmed);
  } else {
    return null;
  }
  if (!Number.isSafeInteger(value) || value < MIN_CLOUD_TIMEOUT_MS || value > MAX_CLOUD_TIMEOUT_MS)
    return null;
  return value;
}

interface RawCloudWebSection {
  sidecarUrl?: unknown;
  sidecarToken?: unknown;
  gridReadTimeoutMs?: unknown;
  applyStepTimeoutMs?: unknown;
  cardNotesOwnerTimeoutMs?: unknown;
  triggerTimeoutMs?: unknown;
}

function withCloudWebEnv(raw: unknown, env: NodeJS.ProcessEnv): unknown {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
  const envEntries: Array<[keyof RawCloudWebSection, string | undefined, boolean]> = [
    ['sidecarUrl', env.CLOUD_SIDECAR_URL, true],
    ['sidecarToken', env.CLOUD_SIDECAR_TOKEN, true],
    ['gridReadTimeoutMs', env.CLOUD_GRID_READ_TIMEOUT_MS, false],
    ['applyStepTimeoutMs', env.CLOUD_APPLY_STEP_TIMEOUT_MS, false],
    ['cardNotesOwnerTimeoutMs', env.CLOUD_CARD_NOTES_OWNER_TIMEOUT_MS, false],
    ['triggerTimeoutMs', env.CLOUD_TRIGGER_TIMEOUT_MS, false],
  ];
  const active = envEntries.filter(
    ([, val, allowEmpty]) => val !== undefined && (allowEmpty || val),
  );
  if (active.length === 0) return raw;
  const record = raw as Record<string, unknown>;
  const existing = record.cloudWeb;
  if (
    existing !== undefined &&
    (!existing || typeof existing !== 'object' || Array.isArray(existing))
  ) {
    return raw;
  }
  const cloudWeb: Record<string, unknown> = existing
    ? { ...(existing as Record<string, unknown>) }
    : {};
  for (const [key, val] of active) cloudWeb[key] = val;
  return { ...record, cloudWeb };
}

function finalizeCloudWeb(raw: RawCloudWebSection): CloudWebConfig {
  const disabled: CloudWebConfig = {
    enabled: false,
    sidecarUrl: '',
    sidecarToken: '',
    gridReadTimeoutMs: DEFAULT_CLOUD_GRID_READ_TIMEOUT_MS,
    applyStepTimeoutMs: DEFAULT_CLOUD_APPLY_STEP_TIMEOUT_MS,
    cardNotesOwnerTimeoutMs: DEFAULT_CLOUD_CARD_NOTES_OWNER_TIMEOUT_MS,
    triggerTimeoutMs: DEFAULT_CLOUD_TRIGGER_TIMEOUT_MS,
  };
  const sidecarUrl = parseCloudSidecarUrl(raw.sidecarUrl);
  const rawToken = typeof raw.sidecarToken === 'string' ? raw.sidecarToken : '';
  const sidecarToken = CLOUD_SIDECAR_TOKEN_RE.test(rawToken) ? rawToken : '';
  const gridReadTimeoutMs = parseCloudTimeoutMs(
    raw.gridReadTimeoutMs,
    DEFAULT_CLOUD_GRID_READ_TIMEOUT_MS,
  );
  const applyStepTimeoutMs = parseCloudTimeoutMs(
    raw.applyStepTimeoutMs,
    DEFAULT_CLOUD_APPLY_STEP_TIMEOUT_MS,
  );
  const cardNotesOwnerTimeoutMs = parseCloudTimeoutMs(
    raw.cardNotesOwnerTimeoutMs,
    DEFAULT_CLOUD_CARD_NOTES_OWNER_TIMEOUT_MS,
  );
  const triggerTimeoutMs = parseCloudTimeoutMs(
    raw.triggerTimeoutMs,
    DEFAULT_CLOUD_TRIGGER_TIMEOUT_MS,
  );
  if (
    !sidecarUrl ||
    !sidecarToken ||
    gridReadTimeoutMs === null ||
    applyStepTimeoutMs === null ||
    cardNotesOwnerTimeoutMs === null ||
    triggerTimeoutMs === null
  ) {
    return disabled;
  }
  return {
    enabled: true,
    sidecarUrl,
    sidecarToken,
    gridReadTimeoutMs,
    applyStepTimeoutMs,
    cardNotesOwnerTimeoutMs,
    triggerTimeoutMs,
  };
}

function finalizeSocialLogin(
  socialLogin: ParsedSections['socialLogin'],
  dir: string,
  configFile: string,
): void {
  const seenIds = new Set<string>();
  const normalized: SocialProviderConfig[] = [];
  for (let i = 0; i < socialLogin.providers.length; i++) {
    const raw = socialLogin.providers[i];
    if (!raw) continue;
    const at = `socialLogin.providers[${i}]`;
    if (seenIds.has(raw.id)) {
      fail(`${configFile}: "${at}.id" duplicates social provider id "${raw.id}"`);
    }
    seenIds.add(raw.id);
    const kind = raw.kind;
    const name = raw.name?.trim() || SOCIAL_DEFAULT_NAMES[kind];
    const clientId = raw.clientId.trim();
    const clientSecret = String(raw.clientSecret || '').trim();
    if (kind !== 'apple' && !clientSecret) {
      fail(`${configFile}: "${at}.clientSecret" is required for ${kind} providers`);
    }
    if (kind !== 'microsoft' && raw.tenant !== undefined) {
      fail(`${configFile}: "${at}.tenant" is only valid for microsoft providers`);
    }
    if (kind !== 'facebook' && raw.graphVersion !== undefined) {
      fail(`${configFile}: "${at}.graphVersion" is only valid for facebook providers`);
    }
    if (kind !== 'google' && raw.nativeGoogle !== undefined) {
      fail(`${configFile}: "${at}.nativeGoogle" is only valid for google providers`);
    }
    if (kind !== 'apple' && (raw.teamId || raw.keyId || raw.privateKey || raw.privateKeyPath)) {
      fail(
        `${configFile}: "${at}" teamId/keyId/privateKey/privateKeyPath are only valid for apple providers`,
      );
    }
    let resolvedPrivateKey: string | undefined;
    let resolvedPrivateKeyPath: string | undefined;
    if (kind === 'apple') {
      if (!raw.teamId?.trim())
        fail(`${configFile}: "${at}.teamId" is required for apple providers`);
      if (!raw.keyId?.trim()) fail(`${configFile}: "${at}.keyId" is required for apple providers`);
      let pem = String(raw.privateKey || '').trim();
      if (raw.privateKeyPath?.trim()) {
        resolvedPrivateKeyPath = path.resolve(dir, raw.privateKeyPath.trim());
        checkPrivate(resolvedPrivateKeyPath);
        // eslint-disable-next-line security/detect-non-literal-fs-filename -- operator-configured Apple private key path from config.json
        if (!fs.existsSync(resolvedPrivateKeyPath)) {
          fail(`${configFile}: "${at}.privateKeyPath" file not found: ${resolvedPrivateKeyPath}`);
        }
        // eslint-disable-next-line security/detect-non-literal-fs-filename -- operator-configured Apple private key path from config.json
        pem = fs.readFileSync(resolvedPrivateKeyPath, 'utf8').trim();
      }
      if (!pem) {
        fail(
          `${configFile}: "${at}" requires either "privateKey" or "privateKeyPath" for apple providers`,
        );
      }
      let keyObj: crypto.KeyObject;
      try {
        keyObj = crypto.createPrivateKey(pem);
      } catch (err) {
        fail(`${configFile}: "${at}" has an invalid Apple private key: ${(err as Error).message}`);
      }
      if (
        keyObj.asymmetricKeyType !== 'ec' ||
        keyObj.asymmetricKeyDetails?.namedCurve !== 'prime256v1'
      ) {
        fail(`${configFile}: "${at}" Apple private key must be an EC P-256 (prime256v1) key`);
      }
      resolvedPrivateKey = pem;
    }
    const tenant = kind === 'microsoft' ? (raw.tenant ?? 'consumers') : undefined;
    const graphVersion = kind === 'facebook' ? (raw.graphVersion ?? 'v24.0') : undefined;
    const pkce = raw.pkce ?? (kind === 'google' || kind === 'microsoft' || kind === 'facebook');
    // Facebook never supplies verified emails and Microsoft /common cannot guarantee email ownership across tenants.
    const defaultAutoLink = kind === 'google';
    const allowEmailAutoLink =
      kind === 'facebook' || (kind === 'microsoft' && tenant === 'common')
        ? false
        : (raw.allowEmailAutoLink ?? defaultAutoLink);
    normalized.push({
      id: raw.id,
      kind,
      name,
      clientId,
      clientSecret,
      ...(tenant ? { tenant } : {}),
      ...(kind === 'apple'
        ? {
            teamId: (raw.teamId ?? '').trim(),
            keyId: (raw.keyId ?? '').trim(),
            privateKey: resolvedPrivateKey,
          }
        : {}),
      ...(resolvedPrivateKeyPath ? { privateKeyPath: resolvedPrivateKeyPath } : {}),
      ...(graphVersion ? { graphVersion } : {}),
      pkce,
      allowEmailAutoLink,
      ...(kind === 'google' ? { nativeGoogle: raw.nativeGoogle === true } : {}),
    });
  }
  (socialLogin as unknown as SocialLoginConfig).providers = normalized;
}

function deepFreeze<T>(value: T): T {
  if (!value || typeof value !== 'object') return value;
  Object.freeze(value);
  for (const prop of Object.values(value as Record<string, unknown>)) deepFreeze(prop);
  return value;
}

/**
 * Returns the canonical HTTPS hub origin for `config.server.publicHost`, or null when running locally without one.
 */
export function hubOriginForConfig(config: Pick<ServerConfig, 'server'>): string | null {
  const host = String(config.server.publicHost || '')
    .trim()
    .toLowerCase()
    .replace(/\/+$/, '');
  return host ? `https://${host}` : null;
}

function isHttpsUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    return (
      parsed.protocol === 'https:' &&
      raw.startsWith('https://') &&
      parsed.username === '' &&
      parsed.password === '' &&
      !raw.includes('#')
    );
  } catch {
    return false;
  }
}

/** True iff Alexa clientId, clientSecret, and a non-empty list of valid HTTPS redirectUris are configured. */
export function isAlexaEnabled(config: Pick<ServerConfig, 'alexa'>): boolean {
  const alexa = config.alexa;
  if (!alexa) return false;
  return Boolean(
    alexa.clientId?.trim() &&
    alexa.clientSecret?.trim() &&
    alexa.redirectUris?.length &&
    alexa.redirectUris.every((uri) => isHttpsUrl(uri.trim())),
  );
}

/** True iff Alexa is enabled and both LWA Event Gateway credentials are configured. */
export function isAlexaEventsConfigured(config: Pick<ServerConfig, 'alexa'>): boolean {
  if (!isAlexaEnabled(config)) return false;
  return Boolean(config.alexa?.lwaClientId?.trim() && config.alexa?.lwaClientSecret?.trim());
}

/**
 * Loads and validates the effective server configuration: defaults < config file < environment variables < CLI flags.
 */
export function loadConfig({
  file: given,
  env = process.env,
  args = process.argv.slice(2),
}: LoadOptions = {}): ServerConfig {
  const flagIdx = args.indexOf('--config');
  const chosen = given || (flagIdx >= 0 ? args[flagIdx + 1] : undefined) || env.DOORKING_CONFIG;
  const configFile = path.resolve(chosen || CONFIG_FILE);
  const { raw, exists } = readRawConfigFile(configFile, Boolean(chosen));
  const parsed = ConfigSchema.safeParse(withCloudWebEnv(raw, env));
  if (!parsed.success) fail(formatConfigError(parsed.error, configFile));
  const sections = parsed.data;
  applyOverrides(sections, env, args);
  finalizeConfigSections(sections, configFile);
  return deepFreeze({ file: exists ? configFile : null, ...sections }) as ServerConfig;
}

/**
 * pg connection settings for the configured database, or for database `name` (the tests' testName) with the same
 * login. Throws when no password or URL is configured.
 *
 * @param db - Database configuration.
 * @param [name] - Display name or filename.
 * @returns `{ connectionString: string } | Record<string, unknown>` result.
 */
export function connectionSettings(
  db: DatabaseConfig,
  name = db.name,
): { connectionString: string } | Record<string, unknown> {
  if (db.url) {
    if (name === db.name) return { connectionString: db.url };
    const url = new URL(db.url);
    url.pathname = `/${name}`;
    return { connectionString: url.toString() };
  }
  if (!db.password)
    fail('No database password: set PGPASSWORD, DATABASE_URL, or database.password in config.json');
  return { host: db.host, port: db.port, user: db.user, password: db.password, database: name };
}

/**
 * The app's login and database name, from database.url when set, else the separate fields.
 *
 * @param db - Database configuration.
 * @returns `{ user: string; password: string; name: string }` result.
 */
export function databaseLogin(db: DatabaseConfig): {
  user: string;
  password: string;
  name: string;
} {
  if (!db.url) return { user: db.user, password: db.password, name: db.name };
  const url = new URL(db.url);
  return {
    user: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
    name: decodeURIComponent(url.pathname.slice(1)),
  };
}

/**
 * The settings with passwords and URLs hidden, for --check-config and the server log.
 *
 * @param config - Validated server configuration.
 * @returns `ServerConfig` result.
 */
export function maskedConfig(config: ServerConfig): ServerConfig {
  return {
    ...config,
    database: {
      ...config.database,
      password: config.database.password ? '***' : '',
      url: config.database.url ? config.database.url.replace(/:[^:@/]*@/, ':***@') : '',
    },
    email: { ...config.email, password: config.email.password ? '***' : '' },
    push: { ...config.push, vapidPrivateKey: config.push.vapidPrivateKey ? '***' : '' },
    socialLogin: {
      ...config.socialLogin,
      providers: config.socialLogin.providers.map((p) => ({
        ...p,
        clientSecret: p.clientSecret ? '***' : '',
        ...(p.privateKey ? { privateKey: '***' } : {}),
      })),
    },
    ...(config.alexa
      ? {
          alexa: {
            ...config.alexa,
            ...(config.alexa.clientSecret ? { clientSecret: '***' } : {}),
            ...(config.alexa.lwaClientSecret ? { lwaClientSecret: '***' } : {}),
          },
        }
      : {}),
    cloudWeb: {
      ...config.cloudWeb,
      sidecarToken: config.cloudWeb.sidecarToken ? '***' : '',
    },
  };
}
