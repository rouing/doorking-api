/**
 * @module src/social
 *
 * Consumer OAuth/OIDC social login for Resident Portal users (Google, Microsoft, Apple, Facebook, LinkedIn).
 *
 * Every social sign-in produces a `social_resident` session (`sessions.auth_class = 'social_resident'`, `strong_at = NULL`)
 * strictly scoped to Resident Portal access on gates where the user has role `resident`, the portal is enabled, and
 * `residentPortal.allowSocialLogin !== false`. Staff-only accounts are refused, hybrid accounts cannot escalate into
 * staff routes or auto-link via email, and new accounts are never auto-created (resident invites only).
 */
import crypto from 'node:crypto';
import * as oidc from 'openid-client';
import type { SocialProviderConfig, SsoProvider } from './config.ts';
import { all, one, phoneDigits, run, transaction, type Store } from './db.ts';
import { parseInviteData } from './email.ts';
import { httpError } from './errors.ts';
import { logger } from './logging.ts';
import { accessOf, getGate, isResidentOnlyUser, userGates } from './gate-list.ts';
import { normalizeResidentPortalPrefs } from './portal.ts';
import { getPrefs } from './prefs.ts';
import { TtlMap } from './shared.ts';
import {
  createSafeOidcFetch,
  findMatchingJwk,
  parseGoogleJwt,
  verifyGoogleJwtSignature,
  type DnsLookupFn,
} from './sso.ts';
import type {
  PublicSocialProviderInfo,
  SessionAuthClass,
  SocialIdentityInfo,
  SocialProviderKind,
} from './types.ts';
export type { PublicSocialProviderInfo, SessionAuthClass, SocialIdentityInfo, SocialProviderKind };
import { findUserByEmail, getUser, recordSignIn, userKey } from './users.ts';

export type SocialMode = 'signin' | 'link' | 'invite';

export interface SocialFlowsOptions {
  /** Optional custom fetch override (for unit/integration tests with mock IdP endpoints). */
  customFetch?: typeof fetch;
  /** Optional DNS lookup override (for deterministic SSRF tests). */
  dnsLookup?: DnsLookupFn;
  /** Test-only flag permitting mock/local fetch without public DNS resolution. Never enable in production. */
  allowPrivateDiscoveryForTest?: boolean;
}

export interface SocialClaims {
  subject: string;
  email: string;
  emailVerified: boolean | null;
  name: string;
  isPrivateEmail?: boolean;
}

export interface SocialInitTicket {
  initBindingHash: Buffer;
  returnHost: string;
  hostGatePhone: string | null;
  providerId: string;
  mode: SocialMode;
  inviteToken?: string;
  linkUsername?: string;
  linkAuthClass?: SessionAuthClass;
  native?: boolean;
  nativeChallenge?: Buffer;
}

export interface SocialFlow {
  state: string;
  nonce: string;
  codeVerifier?: string;
  providerId: string;
  mode: SocialMode;
  inviteToken?: string;
  linkUsername?: string;
  linkAuthClass?: SessionAuthClass;
  returnHost: string;
  hostGatePhone: string | null;
  initBindingHash: Buffer;
  native?: boolean;
  nativeChallenge?: Buffer;
  cookieBindingHash: Buffer;
  redirectUri: string;
  at: number;
}

export interface SocialFinishEntry {
  returnHost: string;
  initBindingHash: Buffer;
  mode: SocialMode;
  username?: string;
  providerId: string;
  hostGatePhone: string | null;
  error?: string;
}

export interface SocialNativeEntry {
  username: string;
  providerId: string;
  hostGatePhone: string | null;
  nativeChallenge: Buffer;
}

export interface SocialFlowResult {
  mode: SocialMode;
  providerId: string;
  returnHost: string;
  hostGatePhone: string | null;
  initBindingHash: Buffer;
  inviteToken?: string;
  linkUsername?: string;
  linkAuthClass?: SessionAuthClass;
  native?: boolean;
  nativeChallenge?: Buffer;
  identity: SocialClaims;
}

export interface SocialIdentityRecord {
  provider: string;
  subject: string;
  username: string;
  email: string;
  linkedAt: string;
  lastUsedAt: string | null;
}

export type SocialAuthOutcome = 'signed-in' | 'linked' | 'invite-accepted';

const GOOGLE_ISSUER = 'https://accounts.google.com';
const GOOGLE_ISSUERS = new Set(['https://accounts.google.com', 'accounts.google.com']);
const MICROSOFT_CONSUMERS_ISSUER =
  'https://login.microsoftonline.com/9188040d-6c67-4c5b-b112-36a304b66dad/v2.0';
const MICROSOFT_COMMON_ISSUER = 'https://login.microsoftonline.com/common/v2.0';
const APPLE_ISSUER = 'https://appleid.apple.com';
const LINKEDIN_ISSUER = 'https://www.linkedin.com/oauth';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const INIT_TICKET_MS = 60_000;
const FLOW_MS = 10 * 60_000;
const FINISH_CODE_MS = 60_000;
const NATIVE_CODE_MS = 60_000;
const NATIVE_CALLBACK_MS = 60_000;
const GOOGLE_NONCE_MS = 5 * 60_000;
const CONFIG_MS = 24 * 3600_000;
const JWKS_MS = 3600_000;
const MAX_ENTRIES = 500;
const OIDC_TIMEOUT_SEC = 10;

export const SOCIAL_STAFF_ONLY_ERROR =
  'Social sign-in is only available for Resident Portal accounts. Sign in with your password, passkey, or staff SSO.';
export const SOCIAL_HYBRID_AUTOLINK_ERROR =
  'An account with this email also manages gates as staff. Sign in with your password, passkey, or staff SSO and link this social login in Account Settings.';
export const SOCIAL_GATE_DISABLED_ERROR = 'Social sign-in is not enabled for this gate.';

function sha256Buf(text: string): Buffer {
  return crypto.createHash('sha256').update(text, 'utf8').digest();
}

export function randomSocialToken(): string {
  return crypto.randomBytes(32).toString('base64url');
}

export function hashSocialBinding(value: string): Buffer {
  return sha256Buf(value);
}

export function verifySocialBinding(cookieValue: string, expectedHash: Buffer): boolean {
  const cleaned = (cookieValue || '').trim();
  if (!cleaned || !expectedHash.length) return false;
  return sameBuf(sha256Buf(cleaned), expectedHash);
}

function sameBuf(a: Buffer, b: Buffer): boolean {
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function sameText(a: string, b: string): boolean {
  const ab = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  return ab.length === bb.length && crypto.timingSafeEqual(ab, bb);
}

function normalizeEmailClaim(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const cleaned = raw.trim().toLowerCase();
  return EMAIL_RE.test(cleaned) ? cleaned : '';
}

function parseBoolOrTrueString(raw: unknown): boolean | null {
  if (typeof raw === 'boolean') return raw;
  if (typeof raw === 'string') {
    const lc = raw.trim().toLowerCase();
    if (lc === 'true' || lc === '1') return true;
    if (lc === 'false' || lc === '0') return false;
  }
  if (typeof raw === 'number') {
    if (raw === 1) return true;
    if (raw === 0) return false;
  }
  return null;
}

function parseAppleUserName(raw: unknown): string {
  if (typeof raw !== 'string' || !raw.trim()) return '';
  if (Buffer.byteLength(raw, 'utf8') > 2048) return '';
  try {
    const parsed = JSON.parse(raw) as { name?: { firstName?: unknown; lastName?: unknown } };
    if (!parsed || typeof parsed !== 'object' || !parsed.name || typeof parsed.name !== 'object')
      return '';
    const first = typeof parsed.name.firstName === 'string' ? parsed.name.firstName.trim() : '';
    const last = typeof parsed.name.lastName === 'string' ? parsed.name.lastName.trim() : '';
    return [first, last].filter(Boolean).join(' ').slice(0, 120);
  } catch {
    return '';
  }
}

/** Public summary of a configured social login provider safe to expose on `/api/session` and `/api/me/social`. */
export function toPublicSocialInfo(provider: SocialProviderConfig): PublicSocialProviderInfo {
  return {
    id: provider.id,
    kind: provider.kind,
    name: provider.name,
    ...(provider.kind === 'google' && provider.nativeGoogle
      ? { googleClientId: provider.clientId }
      : {}),
  };
}

/**
 * Mints a short-lived ES256 `client_secret` JWT for Sign in with Apple using Node's built-in `crypto.sign`.
 * Valid for 5 minutes per Apple's token endpoint specification.
 */
export function mintAppleClientSecret(provider: SocialProviderConfig, now = Date.now()): string {
  if (provider.kind !== 'apple' || !provider.teamId || !provider.keyId || !provider.privateKey) {
    throw httpError('Apple social provider is missing teamId, keyId, or privateKey', 500);
  }
  const iat = Math.floor(now / 1000);
  const header = Buffer.from(
    JSON.stringify({ alg: 'ES256', kid: provider.keyId, typ: 'JWT' }),
  ).toString('base64url');
  const payload = Buffer.from(
    JSON.stringify({
      iss: provider.teamId,
      iat,
      exp: iat + 300,
      aud: APPLE_ISSUER,
      sub: provider.clientId,
    }),
  ).toString('base64url');
  const signingInput = `${header}.${payload}`;
  const signature = crypto.sign('sha256', Buffer.from(signingInput, 'utf8'), {
    key: crypto.createPrivateKey(provider.privateKey),
    dsaEncoding: 'ieee-p1363',
  });
  return `${signingInput}.${signature.toString('base64url')}`;
}

function issuerForProvider(provider: SocialProviderConfig): string {
  switch (provider.kind) {
    case 'google':
      return GOOGLE_ISSUER;
    case 'microsoft':
      return (provider.tenant ?? 'consumers') === 'common'
        ? MICROSOFT_COMMON_ISSUER
        : MICROSOFT_CONSUMERS_ISSUER;
    case 'apple':
      return APPLE_ISSUER;
    case 'linkedin':
      return LINKEDIN_ISSUER;
    case 'facebook':
      throw httpError('Facebook uses OAuth 2.0 rather than OIDC discovery', 500);
  }
}

/** Per-server state store for social OAuth/OIDC handshakes, hub relay tickets, and cached provider discovery. */
export class SocialFlows {
  private readonly initTickets = new TtlMap<SocialInitTicket>(INIT_TICKET_MS, MAX_ENTRIES);
  private readonly flows = new TtlMap<SocialFlow>(FLOW_MS, MAX_ENTRIES);
  private readonly finishCodes = new TtlMap<SocialFinishEntry>(FINISH_CODE_MS, MAX_ENTRIES);
  private readonly nativeCodes = new TtlMap<SocialNativeEntry>(NATIVE_CODE_MS, MAX_ENTRIES);
  private readonly nativeCallbackCache = new TtlMap<string>(NATIVE_CALLBACK_MS, MAX_ENTRIES);
  private readonly googleNonces = new TtlMap<string>(GOOGLE_NONCE_MS, MAX_ENTRIES);
  private readonly configs = new Map<string, { config: oidc.Configuration; at: number }>();
  private readonly appleMetadata = new Map<string, { metadata: oidc.ServerMetadata; at: number }>();
  private readonly jwksCache = new Map<
    string,
    { keys: crypto.webcrypto.JsonWebKey[]; at: number }
  >();
  private readonly opts: SocialFlowsOptions;

  constructor(opts: SocialFlowsOptions = {}) {
    this.opts = opts;
  }

  safeFetch(): typeof fetch {
    return createSafeOidcFetch({
      allowLocal: Boolean(this.opts.allowPrivateDiscoveryForTest),
      baseFetch: this.opts.customFetch,
      dnsLookup: this.opts.dnsLookup,
      allowTenantlessEntra: true,
    });
  }

  private discoveryOptions(): oidc.DiscoveryRequestOptions {
    return {
      timeout: OIDC_TIMEOUT_SEC,
      [oidc.customFetch]: this.safeFetch(),
      ...(this.opts.allowPrivateDiscoveryForTest ? { execute: [oidc.allowInsecureRequests] } : {}),
    };
  }

  async getOidcConfig(
    provider: SocialProviderConfig,
    now = Date.now(),
  ): Promise<oidc.Configuration> {
    const issuer = issuerForProvider(provider);
    if (provider.kind === 'apple') {
      const cached = this.appleMetadata.get(provider.id);
      let metadata: oidc.ServerMetadata;
      if (cached && now - cached.at < CONFIG_MS) {
        metadata = cached.metadata;
      } else {
        const discovered = await oidc.discovery(
          new URL(issuer),
          provider.clientId,
          undefined,
          oidc.ClientSecretPost(mintAppleClientSecret(provider, now)),
          this.discoveryOptions(),
        );
        metadata = discovered.serverMetadata();
        this.appleMetadata.set(provider.id, { metadata, at: now });
      }
      const cfg = new oidc.Configuration(
        metadata,
        provider.clientId,
        undefined,
        oidc.ClientSecretPost(mintAppleClientSecret(provider, now)),
      );
      cfg[oidc.customFetch] = this.safeFetch();
      if (this.opts.allowPrivateDiscoveryForTest) oidc.allowInsecureRequests(cfg);
      return cfg;
    }

    const cacheKey = `${provider.id}:${issuer}:${provider.clientId}`;
    const cached = this.configs.get(cacheKey);
    if (cached && now - cached.at < CONFIG_MS) return cached.config;
    const config = await oidc.discovery(
      new URL(issuer),
      provider.clientId,
      undefined,
      oidc.ClientSecretPost(provider.clientSecret),
      this.discoveryOptions(),
    );
    this.configs.set(cacheKey, { config, at: now });
    return config;
  }

  async getJwks(
    jwksUri: string,
    { forceRefresh = false, now = Date.now() } = {},
  ): Promise<crypto.webcrypto.JsonWebKey[]> {
    const cached = this.jwksCache.get(jwksUri);
    if (!forceRefresh && cached && now - cached.at < JWKS_MS) return cached.keys;
    const res = await this.safeFetch()(jwksUri, { headers: { accept: 'application/json' } });
    if (!res.ok) throw httpError(`Failed to fetch Google signing keys (${res.status})`, 502);
    const body = (await res.json()) as { keys?: unknown };
    if (!body || !Array.isArray(body.keys))
      throw httpError('Google signing keys response was invalid', 502);
    const keys = body.keys as crypto.webcrypto.JsonWebKey[];
    this.jwksCache.set(jwksUri, { keys, at: now });
    return keys;
  }

  issueInitTicket(ticket: SocialInitTicket, now = Date.now()): string {
    const id = crypto.randomBytes(24).toString('base64url');
    this.initTickets.set(id, ticket, now);
    return id;
  }

  takeInitTicket(id: string | null | undefined, now = Date.now()): SocialInitTicket | undefined {
    if (!id) return undefined;
    return this.initTickets.take(id, now);
  }

  putFlow(flow: SocialFlow, now = Date.now()): void {
    this.flows.set(flow.state, flow, now);
  }

  takeFlow(state: string | null | undefined, now = Date.now()): SocialFlow | undefined {
    if (!state) return undefined;
    return this.flows.take(state, now);
  }

  peekFlow(state: string | null | undefined, now = Date.now()): SocialFlow | undefined {
    if (!state) return undefined;
    return this.flows.get(state, now);
  }

  issueFinishCode(entry: SocialFinishEntry, now = Date.now()): string {
    const code = crypto.randomBytes(24).toString('base64url');
    this.finishCodes.set(code, entry, now);
    return code;
  }

  takeFinishCode(code: string | null | undefined, now = Date.now()): SocialFinishEntry | undefined {
    if (!code) return undefined;
    return this.finishCodes.take(code, now);
  }

  issueNativeCode(entry: SocialNativeEntry, now = Date.now()): string {
    const code = crypto.randomBytes(24).toString('base64url');
    this.nativeCodes.set(code, entry, now);
    return code;
  }

  consumeNativeCode(
    code: unknown,
    verifier: unknown,
    now = Date.now(),
  ): { username: string; providerId: string; hostGatePhone: string | null } {
    const codeText = typeof code === 'string' ? code.trim() : '';
    const verifierText = typeof verifier === 'string' ? verifier.trim() : '';
    const entry = codeText ? this.nativeCodes.take(codeText, now) : undefined;
    if (!entry || !verifierText) {
      throw httpError('This sign-in code is invalid or has expired. Try again.', 401);
    }
    if (!sameBuf(sha256Buf(verifierText), entry.nativeChallenge)) {
      throw httpError('This sign-in code is invalid or has expired. Try again.', 401);
    }
    return {
      username: entry.username,
      providerId: entry.providerId,
      hostGatePhone: entry.hostGatePhone,
    };
  }

  rememberNativeCallback(state: string, redirectUrl: string, now = Date.now()): void {
    if (state) this.nativeCallbackCache.set(state, redirectUrl, now);
  }

  getNativeCallback(state: string | null | undefined, now = Date.now()): string | undefined {
    if (!state) return undefined;
    return this.nativeCallbackCache.get(state, now);
  }

  issueGoogleNonce(providerId: string, now = Date.now()): string {
    const nonce = crypto.randomBytes(24).toString('base64url');
    this.googleNonces.set(nonce, providerId, now);
    return nonce;
  }

  consumeGoogleNonce(nonce: string, providerId: string, now = Date.now()): boolean {
    if (!nonce) return false;
    return this.googleNonces.take(nonce, now) === providerId;
  }
}

export interface StartSocialFlowOptions {
  mode: SocialMode;
  redirectUri: string;
  returnHost: string;
  hostGatePhone: string | null;
  initBindingHash: Buffer;
  inviteToken?: string;
  linkUsername?: string;
  linkAuthClass?: SessionAuthClass;
  native?: boolean;
  nativeChallenge?: Buffer;
  now?: number;
}

export interface StartSocialFlowReply {
  url: string;
  state: string;
  cookieBinding: string;
  nativeVerifier?: string;
}

/** Starts a social OAuth/OIDC authorization flow and returns the provider URL plus hub cookie binding. */
export async function startSocialFlow(
  flows: SocialFlows,
  provider: SocialProviderConfig,
  opts: StartSocialFlowOptions,
): Promise<StartSocialFlowReply> {
  const now = opts.now ?? Date.now();
  const state = oidc.randomState();
  const nonce = oidc.randomNonce();
  const usePkce = provider.pkce === true;
  const codeVerifier = usePkce ? oidc.randomPKCECodeVerifier() : undefined;
  const codeChallenge = codeVerifier
    ? await oidc.calculatePKCECodeChallenge(codeVerifier)
    : undefined;
  const cookieBinding = crypto.randomBytes(24).toString('base64url');
  const cookieBindingHash = sha256Buf(cookieBinding);
  const nativeVerifier =
    opts.native && !opts.nativeChallenge ? crypto.randomBytes(32).toString('base64url') : undefined;
  const nativeChallenge = opts.native
    ? (opts.nativeChallenge ?? (nativeVerifier ? sha256Buf(nativeVerifier) : undefined))
    : undefined;

  let authUrl: URL;
  if (provider.kind === 'facebook') {
    const graphVersion = provider.graphVersion || 'v24.0';
    authUrl = new URL(`https://www.facebook.com/${graphVersion}/dialog/oauth`);
    authUrl.searchParams.set('client_id', provider.clientId);
    authUrl.searchParams.set('redirect_uri', opts.redirectUri);
    authUrl.searchParams.set('response_type', 'code');
    authUrl.searchParams.set('scope', 'public_profile,email');
    authUrl.searchParams.set('state', state);
    if (codeChallenge) {
      authUrl.searchParams.set('code_challenge', codeChallenge);
      authUrl.searchParams.set('code_challenge_method', 'S256');
    }
  } else {
    const config = await flows.getOidcConfig(provider, now);
    const params: Record<string, string> = {
      redirect_uri: opts.redirectUri,
      state,
      nonce,
      ...(codeChallenge ? { code_challenge: codeChallenge, code_challenge_method: 'S256' } : {}),
    };
    if (provider.kind === 'google') {
      params.scope = 'openid email profile';
      params.prompt = 'select_account';
    } else if (provider.kind === 'microsoft') {
      params.scope = 'openid email profile';
      params.prompt = 'select_account';
    } else if (provider.kind === 'apple') {
      params.scope = 'name email';
      params.response_mode = 'form_post';
    } else if (provider.kind === 'linkedin') {
      params.scope = 'openid profile email';
    }
    authUrl = oidc.buildAuthorizationUrl(config, params);
  }

  flows.putFlow(
    {
      state,
      nonce,
      ...(codeVerifier ? { codeVerifier } : {}),
      providerId: provider.id,
      mode: opts.mode,
      ...(opts.inviteToken ? { inviteToken: opts.inviteToken } : {}),
      ...(opts.linkUsername ? { linkUsername: opts.linkUsername } : {}),
      ...(opts.linkAuthClass ? { linkAuthClass: opts.linkAuthClass } : {}),
      returnHost: opts.returnHost,
      hostGatePhone: opts.hostGatePhone,
      initBindingHash: opts.initBindingHash,
      ...(opts.native ? { native: true, nativeChallenge } : {}),
      cookieBindingHash,
      redirectUri: opts.redirectUri,
      at: now,
    },
    now,
  );

  return {
    url: authUrl.href,
    state,
    cookieBinding,
    ...(nativeVerifier ? { nativeVerifier } : {}),
  };
}

export interface FinishSocialFlowInput {
  code?: string;
  state?: string;
  error?: string;
  errorDescription?: string;
  appleUserJson?: string;
  cookieBinding?: string;
  now?: number;
}

async function exchangeFacebookCode(
  flows: SocialFlows,
  provider: SocialProviderConfig,
  flow: SocialFlow,
  code: string,
): Promise<SocialClaims> {
  const graphVersion = provider.graphVersion || 'v24.0';
  const tokenBody = new URLSearchParams({
    client_id: provider.clientId,
    client_secret: provider.clientSecret,
    redirect_uri: flow.redirectUri,
    code,
    ...(flow.codeVerifier ? { code_verifier: flow.codeVerifier } : {}),
  });
  const tokenRes = await flows.safeFetch()(
    `https://graph.facebook.com/${graphVersion}/oauth/access_token`,
    {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        accept: 'application/json',
      },
      body: tokenBody.toString(),
    },
  );
  if (!tokenRes.ok) {
    throw httpError(
      `${provider.name} sign-in failed while exchanging the authorization code.`,
      502,
    );
  }
  const tokenJson = (await tokenRes.json()) as { access_token?: unknown };
  const accessToken =
    typeof tokenJson?.access_token === 'string' ? tokenJson.access_token.trim() : '';
  if (!accessToken) {
    throw httpError(`${provider.name} did not return an access token.`, 502);
  }

  const appsecretProof = crypto
    .createHmac('sha256', provider.clientSecret)
    .update(accessToken, 'utf8')
    .digest('hex');
  const meUrl = new URL(`https://graph.facebook.com/${graphVersion}/me`);
  meUrl.searchParams.set('fields', 'id,name,email');
  meUrl.searchParams.set('appsecret_proof', appsecretProof);
  const meRes = await flows.safeFetch()(meUrl.href, {
    method: 'GET',
    headers: {
      authorization: `Bearer ${accessToken}`,
      accept: 'application/json',
    },
  });
  if (!meRes.ok) {
    throw httpError(`${provider.name} sign-in failed while fetching your profile.`, 502);
  }
  const profile = (await meRes.json()) as { id?: unknown; name?: unknown; email?: unknown };
  const subject = typeof profile?.id === 'string' ? profile.id.trim() : '';
  if (!subject) throw httpError(`${provider.name} didn't say who you are.`, 400);
  const name = typeof profile?.name === 'string' ? profile.name.trim().slice(0, 120) : '';
  const email = normalizeEmailClaim(profile?.email);
  return { subject, email, emailVerified: null, name };
}

/** Completes a social OAuth/OIDC callback and verifies state, cookie binding, PKCE, nonce, and provider claims. */
export async function finishSocialFlow(
  flows: SocialFlows,
  provider: SocialProviderConfig,
  input: FinishSocialFlowInput,
): Promise<SocialFlowResult> {
  const now = input.now ?? Date.now();
  const state = (input.state || '').trim();
  const flow = flows.takeFlow(state, now);
  if (input.error) {
    const desc = (input.errorDescription || input.error).slice(0, 200);
    throw httpError(`${provider.name} didn't sign you in: ${desc}`, 400);
  }
  if (!flow || flow.providerId !== provider.id) {
    throw httpError('This sign-in has expired or was already used. Try again.', 400);
  }
  const binding = (input.cookieBinding || '').trim();
  // Web Apple cross-site POST form_post may have its SameSite=None cookie omitted by strict privacy browsers;
  // when present it must match, and Login/Link CSRF is always enforced on first-party GET /api/social/finish via dk_social_init.
  // For native flows (which skip /api/social/finish) and all non-Apple providers, dk_social_flow is always required.
  if (provider.kind === 'apple' && !flow.native) {
    if (binding && !verifySocialBinding(binding, flow.cookieBindingHash)) {
      throw httpError('This sign-in was started in another browser or tab. Try again.', 400);
    }
  } else if (!verifySocialBinding(binding, flow.cookieBindingHash)) {
    throw httpError('This sign-in was started in another browser or tab. Try again.', 400);
  }
  const code = (input.code || '').trim();
  if (!code) throw httpError(`${provider.name} didn't return an authorization code.`, 400);

  let identity: SocialClaims;
  if (provider.kind === 'facebook') {
    identity = await exchangeFacebookCode(flows, provider, flow, code);
  } else {
    const config = await flows.getOidcConfig(provider, now);
    const callbackUrl = new URL(flow.redirectUri);
    callbackUrl.searchParams.set('code', code);
    callbackUrl.searchParams.set('state', state);
    const tokens = await oidc.authorizationCodeGrant(config, callbackUrl, {
      ...(flow.codeVerifier ? { pkceCodeVerifier: flow.codeVerifier } : {}),
      expectedState: state,
      expectedNonce: flow.nonce,
      idTokenExpected: true,
    });
    const claims = tokens.claims() as Record<string, unknown> | undefined;
    if (!claims || typeof claims.sub !== 'string' || !claims.sub.trim()) {
      throw httpError(`${provider.name} didn't say who you are.`, 400);
    }
    const subject = claims.sub.trim();

    if (provider.kind === 'google') {
      const email = normalizeEmailClaim(claims.email);
      const emailVerified = claims.email_verified === true;
      const name = typeof claims.name === 'string' ? claims.name.trim().slice(0, 120) : '';
      identity = { subject, email, emailVerified, name };
    } else if (provider.kind === 'microsoft') {
      const tenant = provider.tenant ?? 'consumers';
      if (tenant === 'common') {
        const tid = typeof claims.tid === 'string' ? claims.tid.trim() : '';
        if (!UUID_RE.test(tid)) {
          throw httpError('Microsoft ID token is missing a valid tenant ID (tid).', 401);
        }
        const expectedIss = `https://login.microsoftonline.com/${tid}/v2.0`;
        if (claims.iss !== expectedIss) {
          throw httpError('Microsoft ID token issuer does not match its tenant ID.', 401);
        }
      } else if (claims.iss !== MICROSOFT_CONSUMERS_ISSUER) {
        throw httpError('Microsoft ID token issuer is invalid for consumer sign-in.', 401);
      }
      const email =
        normalizeEmailClaim(claims.email) || normalizeEmailClaim(claims.preferred_username);
      const xmsEdov = claims.xms_edov;
      const verifiedClaim =
        xmsEdov === true || xmsEdov === 1 || xmsEdov === '1' || claims.email_verified === true;
      const emailVerified = tenant === 'consumers' ? verifiedClaim : false;
      const name = typeof claims.name === 'string' ? claims.name.trim().slice(0, 120) : '';
      identity = { subject, email, emailVerified, name };
    } else if (provider.kind === 'apple') {
      const email = normalizeEmailClaim(claims.email);
      const emailVerified = parseBoolOrTrueString(claims.email_verified);
      const isPrivateEmail = parseBoolOrTrueString(claims.is_private_email) === true;
      const name = parseAppleUserName(input.appleUserJson);
      identity = { subject, email, emailVerified, name, isPrivateEmail };
    } else {
      // LinkedIn OIDC: read claims from ID token, falling back to UserInfo if email or email_verified is absent.
      let email = normalizeEmailClaim(claims.email);
      let emailVerified = parseBoolOrTrueString(claims.email_verified);
      let name = typeof claims.name === 'string' ? claims.name.trim().slice(0, 120) : '';
      if ((!email || emailVerified === null) && tokens.access_token) {
        const userInfo = await oidc
          .fetchUserInfo(config, tokens.access_token, subject)
          .then((res) => res as Record<string, unknown>)
          .catch((err: unknown) => {
            logger('sso')
              .warn`Social UserInfo fallback failed for ${provider.id}: ${(err as Error).message}`;
            return null;
          });
        if (userInfo) {
          email ||= normalizeEmailClaim(userInfo.email);
          emailVerified ??= parseBoolOrTrueString(userInfo.email_verified);
          name ||= typeof userInfo.name === 'string' ? userInfo.name.trim().slice(0, 120) : '';
        }
      }
      identity = { subject, email, emailVerified, name };
    }
  }

  return {
    mode: flow.mode,
    providerId: provider.id,
    returnHost: flow.returnHost,
    hostGatePhone: flow.hostGatePhone,
    initBindingHash: flow.initBindingHash,
    ...(flow.inviteToken ? { inviteToken: flow.inviteToken } : {}),
    ...(flow.linkUsername ? { linkUsername: flow.linkUsername } : {}),
    ...(flow.linkAuthClass ? { linkAuthClass: flow.linkAuthClass } : {}),
    ...(flow.native ? { native: true, nativeChallenge: flow.nativeChallenge } : {}),
    identity,
  };
}

/**
 * Verifies a native Google ID token (e.g. Android Credential Manager) for consumer resident social sign-in.
 * Enforces single-use nonce, Google JWKS signature, `iss`, `aud === provider.clientId`, and `exp`/`iat`,
 * deliberately allowing Android `azp` != web `aud` and applying NO `hostedDomain` (`hd`) restriction.
 */
export async function verifySocialGoogleIdToken(
  flows: SocialFlows,
  provider: SocialProviderConfig,
  idToken: string,
  nonce: string,
  now = Date.now(),
  jwksOverride?: { keys: crypto.webcrypto.JsonWebKey[] },
): Promise<SocialClaims> {
  if (provider.kind !== 'google' || !provider.nativeGoogle) {
    throw httpError(`${provider.name} does not support native Google ID token sign-in`, 400);
  }
  if (!flows.consumeGoogleNonce(nonce, provider.id, now)) {
    throw httpError('This sign-in has expired or was already used. Try again.', 401);
  }
  const parsed = parseGoogleJwt(idToken);
  let jwk: crypto.webcrypto.JsonWebKey | undefined;
  if (jwksOverride) {
    jwk = findMatchingJwk(jwksOverride.keys, parsed.kid, parsed.alg);
  } else {
    const jwksUri = (await flows.getOidcConfig(provider, now)).serverMetadata().jwks_uri;
    if (!jwksUri) throw httpError(`${provider.name} is missing a JWKS URI`, 502);
    const keys = await flows.getJwks(jwksUri, { now });
    jwk =
      findMatchingJwk(keys, parsed.kid, parsed.alg) ||
      findMatchingJwk(
        await flows.getJwks(jwksUri, { forceRefresh: true, now }),
        parsed.kid,
        parsed.alg,
      );
  }
  if (!jwk) throw httpError('Google ID token signing key not found', 401);
  verifyGoogleJwtSignature(jwk, parsed.alg, parsed.signingInput, parsed.signature);

  const payload = parsed.payload;
  const nowSec = now / 1000;
  if (typeof payload.iss !== 'string' || !GOOGLE_ISSUERS.has(payload.iss)) {
    throw httpError('Google ID token issuer is invalid', 401);
  }
  const audOk =
    typeof payload.aud === 'string'
      ? payload.aud === provider.clientId
      : Array.isArray(payload.aud) && payload.aud.includes(provider.clientId);
  if (!audOk) throw httpError('Google ID token audience does not match this server', 401);
  if (
    typeof payload.exp !== 'number' ||
    !Number.isFinite(payload.exp) ||
    nowSec >= payload.exp + 60
  ) {
    throw httpError('Google ID token has expired', 401);
  }
  if (
    payload.iat !== undefined &&
    (typeof payload.iat !== 'number' || !Number.isFinite(payload.iat) || payload.iat > nowSec + 300)
  ) {
    throw httpError('Google ID token issued-at time is invalid', 401);
  }
  if (typeof payload.nonce !== 'string' || !sameText(payload.nonce, nonce)) {
    throw httpError('Google ID token nonce mismatch', 401);
  }
  if (typeof payload.sub !== 'string' || !payload.sub.trim()) {
    throw httpError(`${provider.name} didn't say who you are`, 401);
  }
  return {
    subject: payload.sub.trim(),
    email: normalizeEmailClaim(payload.email),
    emailVerified: payload.email_verified === true,
    name: typeof payload.name === 'string' ? payload.name.trim().slice(0, 120) : '',
  };
}

// --- `user_social_identities` CRUD & Anti-Lockout ---

export async function listSocialIdentities(
  store: Store,
  username: string,
  providers: SocialProviderConfig[],
): Promise<SocialIdentityInfo[]> {
  const byId = new Map(providers.map((p) => [p.id, p]));
  const rows = await all<{
    provider: string;
    subject: string;
    email: string;
    linked_at: string;
    last_used_at: string | null;
  }>(
    store,
    'SELECT provider, subject, email, linked_at, last_used_at FROM user_social_identities WHERE username = $1 ORDER BY linked_at',
    [userKey(username)],
  );
  return rows.map((row) => {
    const provider = byId.get(row.provider);
    return {
      provider: row.provider,
      providerKind: provider?.kind ?? null,
      providerName: provider?.name ?? row.provider,
      subject: row.subject,
      email: row.email,
      linkedAt: row.linked_at,
      lastUsedAt: row.last_used_at,
    };
  });
}

export async function findSocialIdentity(
  store: Store,
  provider: string,
  subject: string,
): Promise<SocialIdentityRecord | null> {
  const row = await one<{
    provider: string;
    subject: string;
    username: string;
    email: string;
    linked_at: string;
    last_used_at: string | null;
  }>(
    store,
    'SELECT provider, subject, username, email, linked_at, last_used_at FROM user_social_identities WHERE provider = $1 AND subject = $2',
    [provider, subject],
  );
  if (!row) return null;
  return {
    provider: row.provider,
    subject: row.subject,
    username: row.username,
    email: row.email,
    linkedAt: row.linked_at,
    lastUsedAt: row.last_used_at,
  };
}

export async function linkSocialIdentity(
  store: Store,
  {
    provider,
    subject,
    username,
    email,
  }: { provider: string; subject: string; username: string; email: string },
): Promise<boolean> {
  const now = new Date().toISOString();
  const changed = await run(
    store,
    `INSERT INTO user_social_identities (provider, subject, username, email, linked_at, last_used_at)
     VALUES ($1, $2, $3, $4, $5, $5)
     ON CONFLICT (provider, subject) DO NOTHING`,
    [provider, subject, userKey(username), email || '', now],
  );
  return changed > 0;
}

export async function touchSocialIdentity(
  store: Store,
  provider: string,
  subject: string,
  email?: string,
): Promise<void> {
  const now = new Date().toISOString();
  if (email) {
    await run(
      store,
      'UPDATE user_social_identities SET last_used_at = $3, email = $4 WHERE provider = $1 AND subject = $2',
      [provider, subject, now, email],
    );
  } else {
    await run(
      store,
      'UPDATE user_social_identities SET last_used_at = $3 WHERE provider = $1 AND subject = $2',
      [provider, subject, now],
    );
  }
}

export async function unlinkSocialIdentity(
  store: Store,
  username: string,
  provider: string,
  subject: string,
): Promise<boolean> {
  const removed = await run(
    store,
    'DELETE FROM user_social_identities WHERE username = $1 AND provider = $2 AND subject = $3',
    [userKey(username), provider, subject],
  );
  return removed > 0;
}

export async function countSocialIdentities(
  store: Store,
  username: string,
  enabledProviderIds?: string[],
): Promise<number> {
  const name = userKey(username);
  if (enabledProviderIds) {
    if (!enabledProviderIds.length) return 0;
    const row = await one<{ c: string }>(
      store,
      'SELECT COUNT(*)::text AS c FROM user_social_identities WHERE username = $1 AND provider = ANY($2::text[])',
      [name, enabledProviderIds],
    );
    return Number(row?.c || 0);
  }
  const row = await one<{ c: string }>(
    store,
    'SELECT COUNT(*)::text AS c FROM user_social_identities WHERE username = $1',
    [name],
  );
  return Number(row?.c || 0);
}

/**
 * Checks whether unlinking `(provider, subject)` from `username` is safe without locking the account out.
 * Hybrid/staff users are ALWAYS allowed to unlink their last social identity; pure residents must retain at
 * least one other working sign-in method (password, passkey, enabled staff SSO, or another enabled social login).
 */
export async function canUnlinkSocialIdentity(
  store: Store,
  username: string,
  provider: string,
  subject: string,
  enabledSsoProviders: SsoProvider[],
  enabledSocialProviderIds: string[],
): Promise<boolean> {
  const name = userKey(username);
  const existing = await one<{ x: number }>(
    store,
    'SELECT 1 AS x FROM user_social_identities WHERE username = $1 AND provider = $2 AND subject = $3',
    [name, provider, subject],
  );
  if (!existing) throw httpError('That linked social sign-in was not found', 404);
  // Hybrid/staff users manage gates via primary auth, so unlinking their last social identity never locks them out.
  if (!(await isResidentOnlyUser(store, name))) return true;
  const user = await getUser(store, name);
  if (user?.hasPassword) return true;
  if (await one(store, 'SELECT 1 AS x FROM passkeys WHERE username = $1 LIMIT 1', [name]))
    return true;
  const ssoLinked = await all<{ provider: string }>(
    store,
    'SELECT provider FROM user_identities WHERE username = $1',
    [name],
  );
  if (ssoLinked.some((row) => enabledSsoProviders.some((p) => p.id === row.provider))) return true;
  if (enabledSocialProviderIds.length) {
    const others = await all<{ provider: string; subject: string }>(
      store,
      'SELECT provider, subject FROM user_social_identities WHERE username = $1 AND NOT (provider = $2 AND subject = $3)',
      [name, provider, subject],
    );
    if (others.some((row) => enabledSocialProviderIds.includes(row.provider))) return true;
  }
  return false;
}

// --- Gate Eligibility & Account Resolution ---

/** Checks whether `phone` is a verified gate with Resident Portal enabled and `allowSocialLogin !== false`. */
export async function isGateSocialLoginEnabled(store: Store, phone: string): Promise<boolean> {
  const digits = phoneDigits(phone);
  if (!digits) return false;
  const rec = await getGate(store, digits);
  if (!rec) return false;
  const prefs = await getPrefs(store, rec.phoneNumber);
  const portal = normalizeResidentPortalPrefs(prefs.residentPortal, rec.systemFamily);
  return portal.enabled && portal.allowSocialLogin !== false;
}

/** Returns gate phone numbers where `username` has `role === 'resident'` and social login is enabled. */
export async function eligibleSocialResidentGatePhones(
  store: Store,
  username: string,
): Promise<string[]> {
  const gates = await userGates(store, username);
  const eligible: string[] = [];
  for (const g of gates) {
    if (g.role !== 'resident') continue;
    const prefs = await getPrefs(store, g.phoneNumber);
    const portal = normalizeResidentPortalPrefs(prefs.residentPortal, g.systemFamily);
    if (portal.enabled && portal.allowSocialLogin !== false) eligible.push(g.phoneNumber);
  }
  return eligible;
}

async function assertUserHasEligibleSocialGate(
  store: Store,
  username: string,
  hostGatePhone: string | null,
): Promise<string[]> {
  const eligible = await eligibleSocialResidentGatePhones(store, username);
  if (hostGatePhone) {
    const digits = phoneDigits(hostGatePhone);
    if (!eligible.includes(digits)) {
      const role = await accessOf(store, digits, username);
      if (role === 'resident') {
        throw httpError(SOCIAL_GATE_DISABLED_ERROR, 403);
      }
      throw httpError(SOCIAL_STAFF_ONLY_ERROR, 403);
    }
    return [digits];
  }
  if (!eligible.length) {
    // Distinguish a resident whose gate opted out of social login from a staff-only user.
    const gates = await userGates(store, username);
    const hasResidentGate = gates.some((g) => g.role === 'resident');
    if (hasResidentGate) throw httpError(SOCIAL_GATE_DISABLED_ERROR, 403);
    throw httpError(SOCIAL_STAFF_ONLY_ERROR, 403);
  }
  return eligible;
}

/**
 * Atomically redeems a resident invitation token using a verified social identity inside a single DB transaction.
 * Preserves the HOA-issued `parsed.email` on `users.email` (never overwrites with Apple private relay or blank Facebook email).
 */
export async function acceptInviteWithSocial(
  store: Store,
  {
    token,
    provider,
    subject,
    providerEmail,
    hostGatePhone,
  }: {
    token: string;
    provider: string;
    subject: string;
    providerEmail: string;
    hostGatePhone: string | null;
  },
): Promise<{ username: string; email: string; gatePhone: string }> {
  const rawToken = String(token || '').trim();
  if (!rawToken) {
    throw httpError(
      'This invitation link is invalid, used, or expired. Ask the gate admin to send a new one.',
      400,
    );
  }
  const tokenHashHex = crypto.createHash('sha256').update(rawToken).digest('hex');

  return transaction(store, async (tx) => {
    const tokenRow = await one<{ username: string; data: string; expires_at: string }>(
      tx,
      'SELECT username, data, expires_at FROM email_tokens WHERE token_hash = $1 AND kind = $2 FOR UPDATE',
      [tokenHashHex, 'invite'],
    );
    if (!tokenRow || new Date(tokenRow.expires_at).getTime() <= Date.now()) {
      throw httpError(
        'This invitation link is invalid, used, or expired. Ask the gate admin to send a new one.',
        400,
      );
    }
    const parsed = parseInviteData(tokenRow.data);
    if (!parsed) {
      throw httpError(
        'This invitation link is invalid, used, or expired. Ask the gate admin to send a new one.',
        400,
      );
    }
    if (parsed.kind !== 'resident') {
      throw httpError('Social sign-in is only available for Resident Portal invitations.', 403);
    }
    const gatePhone = phoneDigits(parsed.phone);
    if (!gatePhone) {
      throw httpError('This resident invitation is missing its community gate.', 400);
    }
    if (hostGatePhone && phoneDigits(hostGatePhone) !== gatePhone) {
      throw httpError('This invitation belongs to a different community gate.', 403);
    }
    const gateRec = await getGate(tx, gatePhone);
    if (!gateRec) {
      throw httpError('The gate for this invitation is no longer available.', 404);
    }
    const portal = normalizeResidentPortalPrefs(
      (await getPrefs(tx, gateRec.phoneNumber)).residentPortal,
      gateRec.systemFamily,
    );
    if (!portal.enabled || portal.allowSocialLogin === false) {
      throw httpError(SOCIAL_GATE_DISABLED_ERROR, 403);
    }

    const username = userKey(tokenRow.username);
    const userRow = await one<{
      username: string;
      password_hash: string;
      email: string | null;
      pending_email: string | null;
    }>(
      tx,
      'SELECT username, password_hash, email, pending_email FROM users WHERE username = $1 FOR UPDATE',
      [username],
    );
    if (!userRow) {
      throw httpError('This invitation link is no longer valid.', 400);
    }
    if (userRow.password_hash !== '!') {
      throw httpError('This invitation has already been accepted.', 409);
    }
    if (!(await isResidentOnlyUser(tx, username))) {
      throw httpError('Social sign-in is only available for Resident Portal invitations.', 403);
    }
    const role = await accessOf(tx, gatePhone, username);
    if (role !== 'resident') {
      throw httpError('Social sign-in is only available for Resident Portal invitations.', 403);
    }

    const hoaEmail = (parsed.email || userRow.pending_email || userRow.email || '')
      .trim()
      .toLowerCase();
    const now = new Date().toISOString();
    // Always preserve HOA email on `users.email`; never overwrite with Apple relay or blank Facebook email.
    await run(
      tx,
      "UPDATE users SET password_hash = $2, email = COALESCE(NULLIF($3, ''), email), pending_email = NULL, must_change = false WHERE username = $1",
      [username, '!sso', hoaEmail],
    );
    await run(tx, 'DELETE FROM email_tokens WHERE username = $1 AND kind IN ($2, $3)', [
      username,
      'invite',
      'verify',
    ]);
    const inserted = await run(
      tx,
      `INSERT INTO user_social_identities (provider, subject, username, email, linked_at, last_used_at)
       VALUES ($1, $2, $3, $4, $5, $5)
       ON CONFLICT (provider, subject) DO NOTHING`,
      [provider, subject, username, providerEmail || '', now],
    );
    if (inserted === 0) {
      const existing = await findSocialIdentity(tx, provider, subject);
      if (!existing || existing.username !== username) {
        throw httpError('This social account is already linked to another user.', 409);
      }
      await touchSocialIdentity(tx, provider, subject, providerEmail || undefined);
    }
    await recordSignIn(tx, username);
    return { username, email: hoaEmail, gatePhone };
  });
}

/**
 * Resolves a verified social identity into a local user for `link`, `invite`, or `signin` mode,
 * enforcing every security invariant (resident-only auto-link, hybrid protection, per-gate opt-out, no auto-create).
 */
export async function completeSocialAuth(
  store: Store,
  provider: SocialProviderConfig,
  {
    mode,
    identity,
    inviteToken,
    linkUsername,
    hostGatePhone,
  }: {
    mode: SocialMode;
    identity: SocialClaims;
    inviteToken?: string;
    linkUsername?: string;
    hostGatePhone: string | null;
  },
): Promise<{ username: string; outcome: SocialAuthOutcome; gatePhone?: string }> {
  if (mode === 'link') {
    if (!linkUsername) throw httpError('Sign in first to link a social account.', 401);
    const username = userKey(linkUsername);
    const user = await getUser(store, username);
    if (!user) throw httpError('Account not found.', 404);
    await assertUserHasEligibleSocialGate(store, username, hostGatePhone);
    const inserted = await linkSocialIdentity(store, {
      provider: provider.id,
      subject: identity.subject,
      username,
      email: identity.email,
    });
    if (!inserted) {
      const existing = await findSocialIdentity(store, provider.id, identity.subject);
      if (existing && existing.username !== username) {
        throw httpError(`This ${provider.name} account is already linked to another user.`, 409);
      }
      await touchSocialIdentity(store, provider.id, identity.subject, identity.email || undefined);
    }
    return { username, outcome: 'linked' };
  }

  if (mode === 'invite') {
    const accepted = await acceptInviteWithSocial(store, {
      token: inviteToken || '',
      provider: provider.id,
      subject: identity.subject,
      providerEmail: identity.email,
      hostGatePhone,
    });
    return {
      username: accepted.username,
      outcome: 'invite-accepted',
      gatePhone: accepted.gatePhone,
    };
  }

  // mode === 'signin'
  const linked = await findSocialIdentity(store, provider.id, identity.subject);
  if (linked) {
    const eligible = await assertUserHasEligibleSocialGate(store, linked.username, hostGatePhone);
    await touchSocialIdentity(store, provider.id, identity.subject, identity.email || undefined);
    await recordSignIn(store, linked.username);
    return { username: linked.username, outcome: 'signed-in', gatePhone: eligible[0] };
  }

  // Email auto-link: strictly disabled for Facebook, Microsoft /common, and Apple private relay emails;
  // requires allowEmailAutoLink + verified email, matches ONLY confirmed `users.email` (never pending_email),
  // and REFUSES hybrid/staff users (409).
  const autoLinkAllowed =
    provider.allowEmailAutoLink === true &&
    provider.kind !== 'facebook' &&
    !(provider.kind === 'microsoft' && (provider.tenant ?? 'consumers') === 'common') &&
    !identity.isPrivateEmail &&
    Boolean(identity.email) &&
    identity.emailVerified === true;

  if (autoLinkAllowed) {
    const byEmail = await findUserByEmail(store, identity.email);
    if (byEmail) {
      if (!(await isResidentOnlyUser(store, byEmail.username))) {
        throw httpError(SOCIAL_HYBRID_AUTOLINK_ERROR, 409);
      }
      const eligible = await assertUserHasEligibleSocialGate(
        store,
        byEmail.username,
        hostGatePhone,
      );
      const inserted = await linkSocialIdentity(store, {
        provider: provider.id,
        subject: identity.subject,
        username: byEmail.username,
        email: identity.email,
      });
      if (!inserted) {
        const existing = await findSocialIdentity(store, provider.id, identity.subject);
        if (!existing || existing.username !== byEmail.username) {
          throw httpError(`This ${provider.name} account is already linked to another user.`, 409);
        }
      }
      await recordSignIn(store, byEmail.username);
      return { username: byEmail.username, outcome: 'linked', gatePhone: eligible[0] };
    }
  }

  throw httpError(
    `There is no Resident Portal account linked to this ${provider.name} login. Accept your community's invitation link or sign in with your password and link it in Account Settings.`,
    403,
  );
}
