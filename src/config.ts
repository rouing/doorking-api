/**
 * @module src/config
 *
 * Server settings: config.json (by default in the project folder; --config or DOORKING_CONFIG for another path),
 * over the built-in defaults, validated with Zod. Environment variables and command-line flags override the file.
 * The file holds the database password, so it must be readable by its owner only (chmod 600), like the encryption
 * key next to it (paths.keyFile). Relative paths in the file are relative to the file's folder.
 */
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { DEFAULT_URL } from './dks-cloud.ts';
import { GATE_DEFAULTS } from './gate-pull.ts';

interface DatabaseConfig {
  url: string; // a full postgres:// URL; when set, host/port/name/user/password are not used
  host: string; port: number; name: string; user: string; password: string;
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
  /**
   * Global providers: group/role name -> `{ "<gatePhone or *>": "admin" | "editor" | "readonly" }`.
   * Gate-scoped providers (`scopePhone` set): group/role name -> `"admin" | "editor" | "readonly"` (applies ONLY to `scopePhone`).
   */
  map: Record<string, StaffGateRole | Record<string, StaffGateRole>>;
}
export interface SsoProvider {
  id: string; name: string; issuer: string; clientId: string; clientSecret: string;
  allowedDomains: string[]; autoCreate: boolean; passwords: boolean; maxAgeHours: number;
  strongAcrs?: string[];
  roleMap?: SsoRoleMap;
  /** Undefined/null for global `config.json` providers; gate phone digits for per-gate DB providers. */
  scopePhone?: string | null;
  /** Whether to show on the unauthenticated login page (default true for global, false for gate). */
  showOnLogin?: boolean;
  /** Whether native Google ID token / Credential Manager sign-in is enabled (default true for global Google, false for gate). */
  nativeGoogle?: boolean;
  /** Gate provider only: auto-assign as optional SSO when creating new staff users on this gate. */
  defaultForNew?: boolean;
}
export interface ServerConfig {
  file: string | null; // the config file read, or null when there was none
  server: { host: string; port: number; publicHost: string; extraPublicHosts: string[]; trustProxy: boolean };
  paths: { media: string; logs: string; keyFile: string }; // absolute
  database: DatabaseConfig;
  dks: { url: string };
  /** stepUpMinutes: how long a passkey confirmation covers the sensitive actions (see STEP_UP in requests.ts). */
  security: { sessionIdleMinutes: number; sessionMaxHours: number; nativeSessionIdleDays: number; nativeSessionMaxDays: number; maxFailedSignIns: number; signInWindowMinutes: number; stepUpMinutes: number };
  schedules: { checkSeconds: number };
  cameras: { ffmpeg: string; tidyMinutes: number }; // ffmpeg: '' = tools/bin, else ffmpeg on the PATH; a path is absolute
  /**
   * SMTP for account emails and gate alerts; host '' = email off. security: 'starttls' (port 587), 'tls' (465) or
   * 'none'. appUrl: the address links in emails point to ('' = https://<server.publicHost>).
   */
  email: { host: string; port: number; security: string; user: string; password: string; from: string; appUrl: string };
  /** Optional VAPID keys for Web Push and optional Firebase Service Account JSON path for Android FCM HTTP v1. */
  push: { vapidPublicKey: string; vapidPrivateKey: string; subject: string; fcmServiceAccountPath: string };
  /** Optional native Android app verification (`/.well-known/assetlinks.json`, WebAuthn `android:apk-key-hash:` origins, and `/download` APK path). */
  android: { packageName: string; sha256CertFingerprints: string[]; apkPath: string };
  /** Optional public app store and download URLs surfaced on `/api/session` and in welcome emails. */
  apps: { androidPlayUrl: string; windowsStoreUrl: string; windowsDownloadUrl: string };
  sso: { providers: SsoProvider[] };
  gateDefaults: typeof GATE_DEFAULTS;
}

const ROOT = path.join(import.meta.dirname, '..');
const CONFIG_FILE = path.join(ROOT, 'config.json');

function fail(msg: string): never { throw new Error(msg); }
const DOMAIN_RE = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/i;

const textField = (def: string) => z.string({ error: 'must be text (in quotes)' }).default(def);
const requiredText = () => z.string({ error: 'must be text (required)' }).trim().min(1, { error: 'must be text (required)' });
const intRange = (min: number, max: number, def: number) =>
  z.int({ error: `must be a whole number from ${min} to ${max}` })
    .min(min, { error: `must be a whole number from ${min} to ${max}` })
    .max(max, { error: `must be a whole number from ${min} to ${max}` })
    .default(def);

const objError = { error: 'must be an object' };

const SsoProviderSchema = z.strictObject({
  id: requiredText().transform((value) => value.toLowerCase()).refine((value) => /^[a-z0-9][a-z0-9-]{0,31}$/.test(value), {
    error: 'must be 1-32 lower-case letters, digits or dashes',
  }),
  name: requiredText(),
  issuer: requiredText().superRefine((value, ctx) => {
    let url: URL;
    try { url = new URL(value); } catch { ctx.addIssue({ code: 'custom', message: 'must be a URL' }); return; }
    const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1';
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) {
      ctx.addIssue({ code: 'custom', message: 'must be an https:// URL' });
      return;
    }
    if (url.hostname === 'login.microsoftonline.com' && /^\/(common|organizations|consumers)(\/|$)/i.test(url.pathname)) {
      ctx.addIssue({ code: 'custom', message: 'must name your Entra tenant (https://login.microsoftonline.com/<tenant ID>/v2.0), not common, organizations or consumers' });
    }
  }),
  clientId: requiredText(),
  clientSecret: z.string({ error: 'must be text' }).trim().default(''),
  allowedDomains: z.array(z.string().regex(DOMAIN_RE), { error: 'must be a list of domains such as ["example.com"]' })
    .default([])
    .transform((list) => list.map((domain) => domain.toLowerCase())),
  autoCreate: z.boolean({ error: 'must be true or false' }).default(false),
  passwords: z.boolean({ error: 'must be true or false' }).default(true),
  maxAgeHours: z.int({ error: 'must be a whole number of hours, 0-720 (0 = no limit)' })
    .min(0, { error: 'must be a whole number of hours, 0-720 (0 = no limit)' })
    .max(720, { error: 'must be a whole number of hours, 0-720 (0 = no limit)' })
    .default(0),
  strongAcrs: z.array(z.string().min(1)).optional(),
  roleMap: z.strictObject({
    claim: z.string().min(1).optional(),
    map: z.record(z.string(), z.record(z.string(), z.enum(['admin', 'editor', 'readonly']))),
  }, objError).optional(),
}, objError).superRefine((provider, ctx) => {
  if (provider.autoCreate && !provider.allowedDomains.length) {
    ctx.addIssue({ code: 'custom', path: ['autoCreate'], message: 'needs allowedDomains' });
  }
});

const SsoSectionSchema = z.strictObject({
  providers: z.array(SsoProviderSchema, { error: 'must be a list' }).default([]).superRefine((providers, ctx) => {
    const seen = new Set<string>();
    for (const provider of providers) {
      if (seen.has(provider.id)) ctx.addIssue({ code: 'custom', message: `two providers have the id "${provider.id}"` });
      seen.add(provider.id);
    }
  }),
}, objError).default({ providers: [] });

const ConfigSchema = z.strictObject({
  server: z.strictObject({
    host: textField('127.0.0.1'),
    port: intRange(1, 65535, 8080),
    publicHost: textField(''),
    extraPublicHosts: z.array(textField('')).default([]),
    trustProxy: z.boolean({ error: 'must be true or false' }).default(false),
  }, objError).prefault({}),
  paths: z.strictObject({
    media: textField('media'),
    logs: textField('logs'),
    keyFile: textField('doorking.key'),
  }, objError).prefault({}),
  database: z.strictObject({
    url: textField(''),
    host: textField('127.0.0.1'),
    port: intRange(1, 65535, 5432),
    name: textField('doorking'),
    user: textField('doorking'),
    password: textField(''),
    poolSize: intRange(1, 100, 5),
    testName: textField('doorking_test'),
  }, objError).prefault({}),
  dks: z.strictObject({
    url: textField(DEFAULT_URL),
  }, objError).prefault({}),
  security: z.strictObject({
    sessionIdleMinutes: intRange(1, 1440, 30),
    sessionMaxHours: intRange(1, 8760, 168),
    nativeSessionIdleDays: intRange(1, 365, 90),
    nativeSessionMaxDays: intRange(1, 3650, 365),
    maxFailedSignIns: intRange(1, 100, 5),
    signInWindowMinutes: intRange(1, 1440, 15),
    stepUpMinutes: intRange(5, 1440, 180),
  }, objError).prefault({}),
  schedules: z.strictObject({
    checkSeconds: intRange(5, 3600, 30),
  }, objError).prefault({}),
  cameras: z.strictObject({
    ffmpeg: textField(''),
    tidyMinutes: intRange(5, 1440, 60),
  }, objError).prefault({}),
  email: z.strictObject({
    host: textField(''),
    port: intRange(1, 65535, 587),
    security: textField('starttls'),
    user: textField(''),
    password: textField(''),
    from: textField(''),
    appUrl: textField(''),
  }, objError).prefault({}),
  push: z.strictObject({
    vapidPublicKey: textField(''),
    vapidPrivateKey: textField(''),
    subject: textField(''),
    fcmServiceAccountPath: textField(''),
  }, objError).prefault({}),
  android: z.strictObject({
    packageName: textField('').refine((value) => !value || /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/.test(value), {
      error: 'must be a valid Android applicationId such as "com.doorking.gate"',
    }),
    sha256CertFingerprints: z.array(
      z.string().trim().regex(/^[0-9a-f]{2}(:[0-9a-f]{2}){31}$/i, {
        error: 'must be colon-separated SHA-256 hex (32 bytes, e.g. "AA:BB:...")',
      }).transform((value) => value.toUpperCase()),
      { error: 'must be a list of SHA-256 certificate fingerprints' },
    ).default([]),
    apkPath: textField(''),
  }, objError).prefault({}),
  apps: z.strictObject({
    androidPlayUrl: textField('https://play.google.com/store/apps/details?id=com.doorking.gate'),
    windowsStoreUrl: textField(''),
    windowsDownloadUrl: textField('https://github.com/rouing/doorking-win/releases/latest'),
  }, objError).prefault({}),
  sso: SsoSectionSchema,
  gateDefaults: z.strictObject({
    siteName: textField(GATE_DEFAULTS.siteName),
    memorySize: textField(GATE_DEFAULTS.memorySize),
    areaCodes: textField(GATE_DEFAULTS.areaCodes),
    modelNumber: textField(GATE_DEFAULTS.modelNumber),
    antiPassBack: textField(GATE_DEFAULTS.antiPassBack),
    interface1816: textField(GATE_DEFAULTS.interface1816),
    dialDelay: textField(GATE_DEFAULTS.dialDelay),
  }, objError).prefault({}),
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
  const at = formatPath(issue.path);
  if (issue.code === 'unrecognized_keys') {
    const key = issue.keys[0];
    return at ? `${where}: unknown setting "${at}.${key}"` : `${where}: unknown section "${key}"`;
  }
  if (issue.path.includes('allowedDomains')) {
    const base = formatPath(issue.path.slice(0, issue.path.indexOf('allowedDomains') + 1));
    return `${where}: "${base}" must be a list of domains such as ["example.com"]`;
  }
  if (issue.message.startsWith('two providers')) return `${where}: ${issue.message}`;
  return at ? `${where}: "${at}" ${issue.message}` : `${where}: ${issue.message}`;
}

/**
 * On Linux/macOS a file holding secrets must not be readable by other users.
 *
 * @param file - File path or filename.
 */
export function checkPrivate(file: string): void {
  if (process.platform === 'win32' || !fs.existsSync(file)) return;
  if (fs.statSync(file).mode & 0o077) fail(`${file} can be read by other users. Run: chmod 600 ${file}`);
}

interface LoadOptions { file?: string; env?: NodeJS.ProcessEnv; args?: string[] }

type ParsedSections = z.infer<typeof ConfigSchema>;

const parsePort = (value: string, key: string): number => {
  const port = Number(value);
  if (!Number.isInteger(port) || port < 0 || port > 65535) fail(`${key} must be a whole number from 0 to 65535`);
  return port;
};

const parseBool = (value: string, key: string): boolean => {
  const normalized = value.trim().toLowerCase();
  if (normalized === 'true' || normalized === '1') return true;
  if (normalized === 'false' || normalized === '0' || normalized === '') return false;
  fail(`${key} must be true or false`);
};

function readRawConfigFile(configFile: string, explicit: boolean): { raw: unknown; exists: boolean } {
  if (!fs.existsSync(configFile)) {
    if (explicit) fail(`Config file ${configFile} not found`);
    return { raw: {}, exists: false };
  }
  let raw: unknown;
  try { raw = JSON.parse(fs.readFileSync(configFile, 'utf8')); } catch (err) { fail(`${configFile} is not valid JSON: ${(err as Error).message}`); }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail(`${configFile} must hold a JSON object`);
  checkPrivate(configFile);
  return { raw, exists: true };
}

const OVERRIDES: [string | null, string | null, (s: ParsedSections, v: string, k: string) => void, boolean?][] = [
  ['HOST', '--host', (s, v) => { s.server.host = v; }, true],
  ['PORT', '--port', (s, v, k) => { s.server.port = parsePort(v, k); }],
  ['PUBLIC_HOST', '--public-host', (s, v) => { s.server.publicHost = v; }, true],
  ['EXTRA_PUBLIC_HOSTS', null, (s, v) => {
    s.server.extraPublicHosts = v.split(',').map((h) => h.trim().toLowerCase()).filter(Boolean);
  }, true],
  ['TRUST_PROXY', null, (s, v, k) => { s.server.trustProxy = parseBool(v, k); }, true],
  ['ANDROID_PLAY_URL', null, (s, v) => { s.apps.androidPlayUrl = v; }, true],
  ['WINDOWS_STORE_URL', null, (s, v) => { s.apps.windowsStoreUrl = v; }, true],
  ['WINDOWS_DOWNLOAD_URL', null, (s, v) => { s.apps.windowsDownloadUrl = v; }, true],
  ['MEDIA_DIR', '--media', (s, v) => { s.paths.media = v; }],
  ['LOGS_DIR', '--logs', (s, v) => { s.paths.logs = v; }],
  ['KEY_FILE', '--key-file', (s, v) => { s.paths.keyFile = v; }],
  ['DATABASE_URL', null, (s, v) => { s.database.url = v; }],
  ['DKS_URL', null, (s, v) => { s.dks.url = v; }],
  ['FFMPEG_PATH', null, (s, v) => { s.cameras.ffmpeg = v; }, true],
  [null, '--site-name', (s, v) => { s.gateDefaults.siteName = v; }],
  [null, '--memory', (s, v) => { s.gateDefaults.memorySize = v; }],
  [null, '--area-codes', (s, v) => { s.gateDefaults.areaCodes = v; }],
  [null, '--anti-passback', (s, v) => { s.gateDefaults.antiPassBack = v; }],
  [null, '--interface-1816', (s, v) => { s.gateDefaults.interface1816 = v; }],
  [null, '--model', (s, v) => { s.gateDefaults.modelNumber = v; }],
];

function applyOverrides(sections: ParsedSections, env: NodeJS.ProcessEnv, args: string[]): void {
  const flag = (name: string): string | undefined => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
  for (const [envKey, , apply, allowEmpty] of OVERRIDES) {
    const val = envKey ? env[envKey] : undefined;
    if (val !== undefined && (allowEmpty || val)) apply(sections, val, envKey!);
  }
  for (const [, flagKey, apply, allowEmpty] of OVERRIDES) {
    const val = flagKey ? flag(flagKey) : undefined;
    if (val !== undefined && (allowEmpty || val)) apply(sections, val, flagKey!);
  }
}

function finalizeConfigSections(sections: ParsedSections, configFile: string): void {
  const dir = path.dirname(configFile);
  sections.server.host = String(sections.server.host).trim();
  if (!sections.server.host) fail(`${configFile}: "server.host" must not be empty`);
  sections.server.publicHost = String(sections.server.publicHost).trim().toLowerCase();
  const seenHosts = new Set<string>(sections.server.publicHost ? [sections.server.publicHost] : []);
  const extraHosts: string[] = [];
  for (const host of sections.server.extraPublicHosts) {
    const normalized = String(host).trim().toLowerCase();
    if (!normalized || seenHosts.has(normalized)) continue;
    seenHosts.add(normalized);
    extraHosts.push(normalized);
  }
  sections.server.extraPublicHosts = extraHosts;
  for (const key of ['androidPlayUrl', 'windowsStoreUrl', 'windowsDownloadUrl'] as const) {
    const value = String(sections.apps[key]).trim();
    if (value) {
      let parsedUrl: URL;
      try { parsedUrl = new URL(value); } catch { fail(`${configFile}: "apps.${key}" must be an https:// URL`); }
      if (parsedUrl.protocol !== 'https:' || !value.startsWith('https://')) {
        fail(`${configFile}: "apps.${key}" must be an https:// URL`);
      }
    }
    sections.apps[key] = value;
  }
  for (const key of ['media', 'logs', 'keyFile'] as const) sections.paths[key] = path.resolve(dir, sections.paths[key]);
  if (!['starttls', 'tls', 'none'].includes(sections.email.security)) fail(`${configFile}: "email.security" must be starttls, tls or none`);
  if (sections.email.host && !/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$|<[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+>$/.test(sections.email.from)) {
    fail(`${configFile}: "email.from" must be an address such as "DoorKing Gate Manager <gate@example.com>" when email.host is set`);
  }
  sections.email.appUrl = String(sections.email.appUrl || (sections.server.publicHost ? `https://${sections.server.publicHost}` : `http://localhost:${sections.server.port}`)).replace(/\/+$/, '');
  // A path (with a folder) is relative to the config file's folder; a bare name such as "ffmpeg" is looked up on the PATH.
  if (/[\\/]/.test(sections.cameras.ffmpeg)) sections.cameras.ffmpeg = path.resolve(dir, sections.cameras.ffmpeg);
  if (sections.android.apkPath.trim()) sections.android.apkPath = path.resolve(dir, sections.android.apkPath.trim());
  if (sections.push.fcmServiceAccountPath.trim()) {
    sections.push.fcmServiceAccountPath = path.resolve(dir, sections.push.fcmServiceAccountPath.trim());
    checkPrivate(sections.push.fcmServiceAccountPath);
  }
}

function deepFreeze<T>(value: T): T {
  if (!value || typeof value !== 'object') return value;
  Object.freeze(value);
  for (const prop of Object.values(value as Record<string, unknown>)) deepFreeze(prop);
  return value;
}

/**
 * Loads and validates the effective server configuration: defaults < config file < environment variables < CLI flags.
 */
export function loadConfig({ file: given, env = process.env, args = process.argv.slice(2) }: LoadOptions = {}): ServerConfig {
  const flagIdx = args.indexOf('--config');
  const chosen = given || (flagIdx >= 0 ? args[flagIdx + 1] : undefined) || env.DOORKING_CONFIG;
  const configFile = path.resolve(chosen || CONFIG_FILE);
  const { raw, exists } = readRawConfigFile(configFile, Boolean(chosen));
  const parsed = ConfigSchema.safeParse(raw);
  if (!parsed.success) fail(formatConfigError(parsed.error, configFile));
  const sections = parsed.data;
  applyOverrides(sections, env, args);
  finalizeConfigSections(sections, configFile);
  return deepFreeze({ file: exists ? configFile : null, ...sections });
}

/**
 * pg connection settings for the configured database, or for database `name` (the tests' testName) with the same
 * login. Throws when no password or URL is configured.
 *
 * @param db - Database configuration.
 * @param [name] - Display name or filename.
 * @returns `{ connectionString: string } | Record<string, unknown>` result.
 */
export function connectionSettings(db: DatabaseConfig, name = db.name): { connectionString: string } | Record<string, unknown> {
  if (db.url) {
    if (name === db.name) return { connectionString: db.url };
    const url = new URL(db.url);
    url.pathname = `/${name}`;
    return { connectionString: url.toString() };
  }
  if (!db.password) fail('No database password: set database.password in config.json (or DATABASE_URL)');
  return { host: db.host, port: db.port, user: db.user, password: db.password, database: name };
}

/**
 * The app's login and database name, from database.url when set, else the separate fields.
 *
 * @param db - Database configuration.
 * @returns `{ user: string; password: string; name: string }` result.
 */
export function databaseLogin(db: DatabaseConfig): { user: string; password: string; name: string } {
  if (!db.url) return { user: db.user, password: db.password, name: db.name };
  const url = new URL(db.url);
  return { user: decodeURIComponent(url.username), password: decodeURIComponent(url.password), name: decodeURIComponent(url.pathname.slice(1)) };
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
    database: { ...config.database, password: config.database.password ? '***' : '', url: config.database.url ? config.database.url.replace(/:[^:@/]*@/, ':***@') : '' },
    email: { ...config.email, password: config.email.password ? '***' : '' },
    push: { ...config.push, vapidPrivateKey: config.push.vapidPrivateKey ? '***' : '' },
    sso: { providers: config.sso.providers.map((provider) => ({ ...provider, clientSecret: provider.clientSecret ? '***' : '' })) },
  };
}
