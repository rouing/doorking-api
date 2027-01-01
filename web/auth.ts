/**
 * @module web/auth
 *
 * Sign-in helpers: rate limits (rate-limiter-flexible), sessions, step-up and re-confirmation, passkey relying party,
 * single sign-on, cookies (@fastify/cookie) and allowed hosts.
 */
import crypto from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { CookieSerializeOptions } from '@fastify/cookie';
import ipaddr from 'ipaddr.js';
import * as dk from '../index.ts';

const DEFAULT_STEP_UP_MS = 180 * 60_000;

/** Returns whether `session` holds valid strong step-up proof (passkey/biometric/MFA SSO, or recorded `strongAt` on MCP grants). */
export function hasStrongStepUp(
  session: Session,
  stepUpMs = DEFAULT_STEP_UP_MS,
  now = Date.now(),
): boolean {
  if (session.mcpGrant) return Boolean(session.strongAt);
  return Boolean(session.strongAt && session.strongAt + stepUpMs > now);
}

/** Returns whether `session` is a signed-in human gate admin (never an API key or MCP grant). */
export function isHumanGateAdmin(session: Session, gate: Pick<Gate, 'role'>): boolean {
  return (
    gate.role === 'admin' &&
    !session.apiKey &&
    !session.mcpGrant &&
    session.oauthClientType !== 'mcp'
  );
}
import type { Gate, GateSseEvent, Reply, Session } from './context.ts';
import type { ContextModule } from './context.ts';
import { logger } from '../src/logging.ts';
import { MCP_ACCESS_TOKEN_PREFIX } from '../src/oauth-mcp.ts';

interface OpenSseOptions {
  req: FastifyRequest;
  reply: FastifyReply;
  gate: Gate;
  session: Session;
  account?: string;
  onStart: (writeEvent: (eventName: string, payload: unknown) => void) => void;
  onEvent: (ev: GateSseEvent, writeEvent: (eventName: string, payload: unknown) => void) => void;
  verifyAccess?: () => Promise<boolean>;
  requireStaff?: boolean;
  /** Optional pre-created unsubscribe handle when the caller subscribed before reading snapshot state. */
  unsubscribe?: () => void;
  /** Called with the stream cleanup function before `onStart` runs so pre-subscribed callers can close on revocation. */
  onCloseReady?: (cleanup: () => void) => void;
}

/**
 * Normalizes a `Host` header value: lowercases, strips trailing hostname dot and default `:80`/`:443` ports,
 * preserves explicit non-default ports and bracketed IPv6 literals. Never reads `X-Forwarded-Host`.
 */
export function normalizeHostHeader(raw: unknown): string {
  const trimmed = dk.toText(raw).trim().toLowerCase();
  if (!trimmed) return '';
  if (trimmed.startsWith('[')) {
    const end = trimmed.indexOf(']');
    if (end === -1) return trimmed;
    const hostPart = trimmed.slice(0, end + 1);
    const rest = trimmed.slice(end + 1);
    if (!rest || rest === ':80' || rest === ':443') return hostPart;
    return `${hostPart}${rest}`;
  }
  const colon = trimmed.lastIndexOf(':');
  if (colon > 0 && trimmed.indexOf(':') === colon) {
    const hostname = trimmed.slice(0, colon).replace(/\.+$/, '');
    const port = trimmed.slice(colon + 1);
    if (port === '80' || port === '443') return hostname;
    return `${hostname}:${port}`;
  }
  return trimmed.replace(/\.+$/, '');
}

/** Canonical request host derived strictly from `req.headers.host` (never `X-Forwarded-Host`). */
export function requestHost(req: FastifyRequest): string {
  return normalizeHostHeader(req.headers.host);
}

/**
 * Create auth.
 *
 * @param deps - Injected module dependencies.
 * @param listeningPort - Actual HTTP port for the loopback authorities.
 * @returns Operation result.
 */
export function createAuth(deps: ContextModule, listeningPort = () => deps.PORT) {
  const {
    config,
    gateEvents,
    IDLE_MS,
    MAX_AGE_MS,
    MAX_FAILED_SIGN_INS,
    PUBLIC_HOSTS,
    SIGN_IN_WINDOW_MS,
    STEP_UP_MS,
    socialFlowsOptions,
    ssoFlowsOptions,
    store,
  } = deps;
  const PUBLIC_HOST_SET = new Set(PUBLIC_HOSTS);
  const INTERNAL_HOST_SET = new Set(config.server.internalHosts);
  const localhostOrigin = () => `http://localhost:${listeningPort()}`;
  function isLoopbackHost(host: string): boolean {
    const port = listeningPort();
    return port > 0 && (host === `127.0.0.1:${port}` || host === `localhost:${port}`);
  }
  let domainToGate = new Map<string, { phone: string; slug: string | null }>();
  let phoneToDomain = new Map<string, string>();
  async function reloadDomains(): Promise<void> {
    const verified = config.server.customDomains.enabled
      ? await dk.loadAllVerifiedGateDomains(store)
      : [];
    const nextByDomain = new Map<string, { phone: string; slug: string | null }>();
    const nextByPhone = new Map<string, string>();
    for (const entry of verified) {
      const domain = normalizeHostHeader(entry.domain);
      const phone = dk.phoneDigits(entry.phone);
      if (!domain || !phone) continue;
      nextByDomain.set(domain, { phone, slug: entry.slug });
      nextByPhone.set(phone, domain);
    }
    domainToGate = nextByDomain;
    phoneToDomain = nextByPhone;
  }
  function isInternalRequest(req: FastifyRequest): boolean {
    if (
      req.headers['x-forwarded-for'] !== undefined ||
      req.headers['x-forwarded-proto'] !== undefined ||
      req.headers['x-forwarded-host'] !== undefined
    )
      return false;
    const remote = req.socket.remoteAddress || '';
    if (!remote) return false;
    try {
      if (ipaddr.process(remote).range() === 'unicast') return false;
    } catch {
      return false;
    }
    const host = requestHost(req);
    return isLoopbackHost(host) || INTERNAL_HOST_SET.has(host);
  }
  const isPublicHost = (host: string): boolean => {
    const h = normalizeHostHeader(host);
    return PUBLIC_HOST_SET.has(h) || domainToGate.has(h);
  };
  const isAllowedHost = (host: string): boolean => {
    const h = normalizeHostHeader(host);
    return (
      isLoopbackHost(h) || PUBLIC_HOST_SET.has(h) || domainToGate.has(h) || INTERNAL_HOST_SET.has(h)
    );
  };
  const isAllowedOrigin = (origin: string): boolean => {
    const lc = String(origin || '')
      .trim()
      .toLowerCase();
    if (lc.startsWith('http://')) return isLoopbackHost(lc.slice('http://'.length));
    if (!lc.startsWith('https://')) return false;
    const hostPart = lc.slice('https://'.length);
    if (!hostPart || hostPart.includes('/')) return false;
    return isPublicHost(normalizeHostHeader(hostPart));
  };
  const gatePhoneForHost = (host: string): string | null =>
    domainToGate.get(normalizeHostHeader(host))?.phone ?? null;
  const hostGatePhone = (req: FastifyRequest): string | null => gatePhoneForHost(requestHost(req));
  const verifiedDomainOf = (phone: string): string | null =>
    phoneToDomain.get(dk.phoneDigits(phone)) ?? null;
  const allAllowedPublicHosts = (): string[] => [
    ...new Set([...PUBLIC_HOSTS, ...domainToGate.keys()]),
  ];
  const verifiedDomainsSnapshot = (): dk.VerifiedGateDomainEntry[] =>
    [...domainToGate.entries()].map(([domain, info]) => ({
      phone: info.phone,
      domain,
      slug: info.slug,
    }));
  /** PostgreSQL-backed rate limiters per point cap, window = SIGN_IN_WINDOW_MS (`rate_limit_buckets`). */
  const windowSec = Math.max(1, Math.ceil(SIGN_IN_WINDOW_MS / 1000));
  const limiters = new Map<number, dk.PgRateLimiter>();
  const limiterFor = (points: number): dk.PgRateLimiter => {
    let limiter = limiters.get(points);
    if (!limiter) {
      limiter = dk.createPgRateLimiter(store.pool, {
        keyPrefix: `auth_${points}`,
        points,
        duration: windowSec,
        failClosed: true,
        schemaName: store.schema,
      });
      limiters.set(points, limiter);
    }
    return limiter;
  };
  const RESET_PER_ACCOUNT = 3;
  const PER_ADDRESS = 30;
  // Active `${user}|${ip}` keys per user with expiry, pruned on sweep and capped so memory stays bounded.
  const MAX_TRACKED_USERS = 1000;
  const userIpKeys = new Map<string, Map<string, number>>();
  function rememberUserIp(user: string, key: string): void {
    const expiresAt = Date.now() + SIGN_IN_WINDOW_MS;
    let entries = userIpKeys.get(user);
    if (!entries) {
      if (userIpKeys.size >= MAX_TRACKED_USERS) pruneUserIpKeys();
      if (userIpKeys.size >= MAX_TRACKED_USERS) {
        const oldest = userIpKeys.keys().next().value;
        if (oldest !== undefined) userIpKeys.delete(oldest);
      }
      entries = new Map();
      userIpKeys.set(user, entries);
    }
    entries.set(key, expiresAt);
  }
  function pruneUserIpKeys(now = Date.now()): void {
    for (const [user, entries] of userIpKeys) {
      for (const [key, expiresAt] of entries) if (expiresAt <= now) entries.delete(key);
      if (!entries.size) userIpKeys.delete(user);
    }
  }

  /**
   * Records a request; true when the key already reached `limit` requests in the window (the request is refused).
   *
   * @param key - Rate-limit bucket key.
   * @param limit - Maximum requests allowed in the window.
   * @returns Promise resolving to `true` when the limit is exceeded.
   */
  async function overLimit(key: string, limit: number): Promise<boolean> {
    const res = await limiterFor(limit).consume(key);
    return !res.allowed;
  }
  const clientIp = (req: FastifyRequest): string =>
    dk.clientAddress(
      req.socket.remoteAddress,
      req.headers['x-forwarded-for'],
      config.server.trustProxy,
    );
  /**
   * While no account exists, creating the first one needs this code, printed only to the server's console (journalctl),
   * so a stranger reaching a fresh public install can't claim it first.
   */
  const setup = { code: '', running: false }; // the first-account setup code while no account exists; running: one being created
  /**
   * A new setup code (printed to the console by Application while no account exists).
   *
   * @returns `string` result.
   */
  function newSetupCode(): string {
    setup.code = crypto.randomBytes(5).toString('hex');
    return setup.code;
  }
  const setupCodeMatches = (given: unknown): boolean => {
    const code = Buffer.from(dk.toText(given).trim().toLowerCase());
    return (
      Boolean(setup.code) &&
      code.length === Buffer.byteLength(setup.code) &&
      crypto.timingSafeEqual(code, Buffer.from(setup.code))
    );
  };
  const endSetup = () => {
    setup.code = '';
  };
  /**
   * Runs the first-account setup one request at a time (null: one is already running).
   *
   * @param fn - Callback function to execute.
   * @returns Promise resolving to `T | null`.
   */
  async function oneSetupAtATime<T>(fn: () => Promise<T>): Promise<T | null> {
    if (setup.running) return null;
    setup.running = true;
    try {
      return await fn();
    } finally {
      setup.running = false;
    }
  }
  const approvals = new dk.PasskeyApprovals(); // codes from a signed-in device that let another device add a passkey
  const pushApprovals = new dk.PasskeyPushApprovals(); // push-notification passkey approvals with 2-digit number match
  const NATIVE_IDLE_MS = config.security.nativeSessionIdleDays * 86400000;
  const NATIVE_MAX_AGE_MS = config.security.nativeSessionMaxDays * 86400000;
  /**
   * Failed sign-in limits (dk.signInKeys); "me:<user>" counts the signed-in user's own password checks (confirmOwnPassword).
   *
   * @param user - Local account username (or actor name for audit logs).
   * @param ip - Client IP address.
   * @returns Computed result.
   */
  const signInKeys = (user: string, ip: string) =>
    dk.signInKeys(user, dk.normalizeRateLimitIp(ip), MAX_FAILED_SIGN_INS);
  /** Safely refunds 1 consumed point in `rate_limit_buckets` without driving a cleared or expired bucket negative. */
  async function safeReward(key: string, limit: number): Promise<void> {
    await limiterFor(limit).reward(key);
  }

  /**
   * Atomically checks and counts a password try before the password is verified, so concurrent tries can't burst past
   * the limit. Returns null when over limit (rolling back any earlier keys), else a function that refunds the try
   * when the password was right or the check errored.
   *
   * @param keys - Rate-limit keys and their point caps.
   * @returns Promise resolving to a refund callback, or `null` when rate-limited.
   */
  async function countTry(keys: [string, number][]): Promise<(() => Promise<void>) | null> {
    const consumed: [string, number][] = [];
    for (const [key, limit] of keys) {
      const res = await limiterFor(limit).consume(key);
      if (!res.allowed) {
        await Promise.all(
          consumed.map(([consumedKey, consumedLimit]) => safeReward(consumedKey, consumedLimit)),
        );
        return null;
      }
      consumed.push([key, limit]);
    }
    for (const [key] of consumed) {
      if (key.includes('|')) rememberUserIp(key.slice(0, key.indexOf('|')), key);
    }
    return async () => {
      await Promise.all(
        consumed.map(([consumedKey, consumedLimit]) => safeReward(consumedKey, consumedLimit)),
      );
    };
  }
  /**
   * Forgets the failed sign-ins of a user name from one address (after a sign-in that worked there).
   *
   * @param user - Local account username.
   * @param ip - Client IP address.
   */
  async function clearFailedSignIn(user: string, ip: string): Promise<void> {
    const key = `${user}|${dk.normalizeRateLimitIp(ip)}`;
    await limiterFor(MAX_FAILED_SIGN_INS).delete(key);
    const entries = userIpKeys.get(user);
    entries?.delete(key);
    if (entries && !entries.size) userIpKeys.delete(user);
  }
  /**
   * Forgets an account's failed sign-ins across all addresses (after a password reset).
   *
   * @param user - Local account username.
   */
  async function clearFailures(user: string): Promise<void> {
    const ops: Promise<unknown>[] = [
      limiterFor(MAX_FAILED_SIGN_INS * dk.SIGN_IN_USER_FACTOR).delete(user),
      limiterFor(MAX_FAILED_SIGN_INS).delete(`me:${user}`),
    ];
    for (const key of userIpKeys.get(user)?.keys() || [])
      ops.push(limiterFor(MAX_FAILED_SIGN_INS).delete(key));
    userIpKeys.delete(user);
    await Promise.all(ops);
  }
  // Persists password-only step-up expiration in `sessions.password_step_up_until` so it survives restarts/revocations.
  const markPasswordStepUp = async (tokenHash: string, now = Date.now()): Promise<number> => {
    await dk.run(store, 'UPDATE sessions SET password_step_up_until = $2 WHERE token_hash = $1', [
      tokenHash,
      new Date(now + STEP_UP_MS).toISOString(),
    ]);
    return now;
  };
  const clearPasswordStepUp = async (tokenHash: string): Promise<void> => {
    await dk.run(store, 'UPDATE sessions SET password_step_up_until = NULL WHERE token_hash = $1', [
      tokenHash,
    ]);
  };

  /** Ends idle sessions (they are kept in the database, so they survive a restart) and prunes expired rate-limit tracking. */
  async function sweepSessions() {
    try {
      for (const user of await dk.sweepSessions(
        store,
        IDLE_MS,
        MAX_AGE_MS,
        NATIVE_IDLE_MS,
        NATIVE_MAX_AGE_MS,
      )) {
        logger('session').info`${user} signed out (idle or signed in too long ago)`;
      }
      const staleKeys = await dk.sweepStaleBiometricKeys(store, NATIVE_IDLE_MS);
      if (staleKeys > 0) {
        logger('session').info`Removed ${staleKeys} stale unlinked biometric key(s)`;
      }
      const expiredDomains = await dk.sweepExpiredPendingDomains(store);
      if (expiredDomains > 0) {
        logger('gates').info`Removed ${expiredDomains} expired pending custom domain(s)`;
      }
    } catch (err) {
      logger('session').error`Session sweep failed: ${(err as Error).message}`;
    }
    const now = Date.now();
    pruneUserIpKeys(now);
    approvals.sweep(now);
    pushApprovals.sweep(now);
    biometricChallenges.sweep(now);
  }
  const NATIVE_SESSION_PREFIX = 'dks_';
  const wantsBearerSession = (req: FastifyRequest): boolean =>
    typeof req.headers['x-client-auth'] === 'string' &&
    req.headers['x-client-auth'].trim().toLowerCase() === 'bearer';
  const sessionClientFor = (req: FastifyRequest): dk.SessionClient =>
    wantsBearerSession(req) ? 'native' : 'web';
  const sessionTokenFor = (req: FastifyRequest, tok: string): { sessionToken?: string } =>
    wantsBearerSession(req) ? { sessionToken: `${NATIVE_SESSION_PREFIX}${tok}` } : {};

  async function sessionFromToken(sid: string | undefined): Promise<Session | null> {
    const rawSid =
      sid && (sid.startsWith(NATIVE_SESSION_PREFIX) || sid.startsWith(MCP_ACCESS_TOKEN_PREFIX))
        ? sid.slice(4)
        : sid;
    if (!rawSid || !/^[a-f0-9]{64}$/.test(rawSid)) return null;
    const found = await dk.findSession(
      store,
      rawSid,
      IDLE_MS,
      MAX_AGE_MS,
      NATIVE_IDLE_MS,
      NATIVE_MAX_AGE_MS,
    );
    if (!found) return null;
    const user = await dk.getUser(store, found.username);
    if (!user) return null;
    /** A linked provider that turns passwords off: the password can't be changed there, so it isn't asked for. */
    let mustChangePassword = user.mustChangePassword;
    if (mustChangePassword && (await passwordOff(user.username))) {
      await dk.clearMustChangePassword(store, user.username);
      mustChangePassword = false;
    }
    return {
      tokenHash: found.tokenHash,
      user: user.username,
      gate: found.gate,
      mustChangePassword,
      strongAt: found.strongAt,
      passwordStepUpUntil: found.passwordStepUpUntil ?? null,
      signedInAt: found.signedInAt,
      authClass: found.authClass,
      mcpGrant: found.mcpGrant,
      oauthGrantId: found.oauthGrantId,
      oauthClientType: found.oauthClientType,
      oauthOrigin: found.oauthOrigin,
      client: found.client,
    };
  }
  async function currentSession(req: FastifyRequest): Promise<Session | null> {
    const sid = req.cookies?.sid;
    if (!sid || !/^[a-f0-9]{64}$/.test(sid)) return null;
    const session = await sessionFromToken(sid);
    return session?.oauthClientType === 'mcp' ? null : session;
  }
  /** Until when strong confirmation (passkey, hardware biometric, or MFA SSO) is valid (ms), or null. */
  const strongUntil = (session: Session): number | null =>
    session.strongAt && session.strongAt + STEP_UP_MS > Date.now()
      ? session.strongAt + STEP_UP_MS
      : null;
  /** Until when password-only step-up (for accounts without passkeys) is valid (ms), or null. */
  const passwordStepUpUntil = (session: Session): number | null =>
    session.passwordStepUpUntil && session.passwordStepUpUntil > Date.now()
      ? session.passwordStepUpUntil
      : null;
  /** Until when any step-up confirmation (strong or password-only) covers standard STEP_UP routes. */
  const stepUpUntil = (session: Session): number | null =>
    strongUntil(session) ?? passwordStepUpUntil(session);
  /**
   * The refusal of a sensitive action without a recent step-up confirmation (see STEP_UP).
   * `requireStrong` disallows password fallback (e.g. `requireStrongAdmin`, `requirePasskeyForBuzz`, biometric key deletion).
   */
  async function stepUpRefusal(
    session: Session,
    extra = '',
    { requireStrong = false }: { requireStrong?: boolean } = {},
  ): Promise<Reply> {
    const hasPasskey = (await dk.listPasskeys(store, session.user)).length > 0;
    const user = await dk.getUser(store, session.user);
    const canUsePassword =
      !requireStrong &&
      !hasPasskey &&
      Boolean(user?.hasPassword && !(await passwordOff(session.user)));
    const message = hasPasskey
      ? "Confirm it's you with your passkey to do this."
      : canUsePassword
        ? "Confirm it's you with your password to do this."
        : 'This needs a passkey. Add one in User Settings (Passkeys), then try again.';
    return [
      403,
      {
        stepUp: true,
        ...(requireStrong && { code: 'STRONG_AUTH_REQUIRED', strongRequired: true }),
        hasPasskey,
        canUsePassword,
        error: message + extra,
      },
    ];
  }
  /**
   * Re-confirming who it is before a sensitive account change (email, adding or removing a passkey), so a stolen session
   * alone isn't enough; dk.reauthNeeded decides how. Returns the refusal, or null.
   */
  const SIGN_IN_AGAIN = `For your security, sign out and sign in again, then make this change within ${STEP_UP_MS / 60000} minutes.`;
  const LOST_PASSKEY = ` Lost your passkey? Reset your password with the email link, sign in, and change your passkeys within ${STEP_UP_MS / 60000} minutes.`;
  async function reauthNeed(session: Session, change: dk.ReauthChange): Promise<dk.Reauth> {
    const user = await dk.getUser(store, session.user);
    if (!user) return 'sign-in-again';
    return dk.reauthNeeded(
      {
        strong: Boolean(strongUntil(session)),
        hasPassword: user.hasPassword,
        passkeys: (await dk.listPasskeys(store, session.user)).length,
        signedInAt: session.signedInAt,
        resetAt: user.resetAt ? new Date(user.resetAt).getTime() : null,
        now: Date.now(),
        windowMs: STEP_UP_MS,
      },
      change,
    );
  }
  async function reauthRefusal(
    session: Session,
    change: dk.ReauthChange,
    given?: unknown,
  ): Promise<Reply | null> {
    const need = await reauthNeed(session, change);
    if (need === 'ok') return null;
    if (need === 'password') return confirmOwnPassword(session.user, given);
    if (need === 'step-up') return stepUpRefusal(session, change === 'email' ? '' : LOST_PASSKEY);
    return [403, { error: SIGN_IN_AGAIN }];
  }
  const meReply = async (user: dk.User) => ({
    username: user.username,
    email: user.email,
    pendingEmail: user.pendingEmail,
    phone: user.phone,
    dark: user.dark,
    notifyAccess: user.notifyAccess,
    notifyAlerts: user.notifyAlerts,
    alertPrefs: user.alertPrefs,
    hiddenRelays: user.hiddenRelays,
    isServerAdmin: user.isServerAdmin,
    pendingShareInviteCount: await dk.countPendingShareInvites(store, user.username),
  });
  /**
   * The site name passkeys are tied to for this request: the public name (over HTTPS), or localhost on the server
   * itself; null for any other host (such as 127.0.0.1, which WebAuthn doesn't accept).
   */
  const challenges = new dk.PasskeyChallenges(); // this server's passkey challenges
  const biometricChallenges = new dk.BiometricChallenges(); // this server's hardware biometric step-up challenges
  const androidOrigins = config.android.sha256CertFingerprints.map((fp) =>
    dk.androidApkKeyHashOrigin(fp),
  );
  function relyingParty(req: FastifyRequest): dk.RelyingParty | null {
    const host = requestHost(req);
    if (isPublicHost(host)) {
      const webOrigin = `https://${host}`;
      return {
        rpID: host,
        origin: androidOrigins.length ? [webOrigin, ...androidOrigins] : webOrigin,
        challenges,
      };
    }
    if (host.startsWith('localhost:') && isLoopbackHost(host)) {
      const webOrigin = `http://${host}`;
      return {
        rpID: 'localhost',
        origin: androidOrigins.length ? [webOrigin, ...androidOrigins] : webOrigin,
        challenges,
      };
    }
    return null;
  }
  /**
   * Synchronous in-memory SSO registry holding all enabled per-gate DB providers.
   * Refreshed at startup (`reloadSso`) and immediately on every gate SSO mutation.
   */
  let ssoProviders: dk.SsoProvider[] = [];
  let ssoById = new Map<string, dk.SsoProvider>();
  const ssoFlows = new dk.SsoFlows(ssoFlowsOptions); // this server's sign-ins in progress
  const socialFlows = new dk.SocialFlows(socialFlowsOptions); // this server's resident social sign-ins in progress
  const socialProviders = (): dk.SocialProviderConfig[] =>
    config.socialLogin.enabled ? config.socialLogin.providers : [];
  const socialProviderOf = (id: unknown): dk.SocialProviderConfig | undefined =>
    typeof id === 'string' && config.socialLogin.enabled
      ? config.socialLogin.providers.find((p) => p.id === id)
      : undefined;
  const originForAllowedHost = (host: string): string | null => {
    const h = normalizeHostHeader(host);
    if (!h) return null;
    if (isPublicHost(h)) return `https://${h}`;
    if (isLoopbackHost(h)) return `http://${h}`;
    return null;
  };
  const socialHubOrigin = (req: FastifyRequest): string | null => {
    if (PUBLIC_HOSTS[0]) return `https://${PUBLIC_HOSTS[0]}`;
    return originForAllowedHost(requestHost(req));
  };
  async function reloadSso(): Promise<void> {
    const gateProviders = await dk.loadAllEnabledGateSsoProviders(store);
    ssoProviders = gateProviders;
    ssoById = new Map(gateProviders.map((provider) => [provider.id, provider]));
  }
  const allSsoProviders = (): dk.SsoProvider[] => ssoProviders;
  const providerOf = (id: unknown): dk.SsoProvider | undefined =>
    typeof id === 'string' ? ssoById.get(id) : undefined;
  function loginSsoList(
    gatePhone?: string | null,
    { hostBound = false }: { hostBound?: boolean } = {},
  ): dk.SsoProviderInfo[] {
    const targetPhone = gatePhone ? dk.phoneDigits(gatePhone) : '';
    if (!targetPhone) return [];
    return ssoProviders
      .filter(
        (provider) =>
          dk.phoneDigits(provider.scopePhone) === targetPhone &&
          (hostBound || provider.showOnLogin === true),
      )
      .map((provider) => dk.toPublicSsoInfo(provider));
  }
  /**
   * Where a provider sends the browser back: like passkeys, the public HTTPS host, or localhost on the server.
   *
   * @param req - Incoming Fastify request.
   * @param provider - Configured OpenID Connect SSO provider.
   * @returns `string | null` result.
   */
  const ssoRedirect = (req: FastifyRequest, provider: dk.SsoProvider): string | null => {
    const rp = relyingParty(req);
    const webOrigin = rp ? (Array.isArray(rp.origin) ? rp.origin[0] : rp.origin) : null;
    return webOrigin ? `${webOrigin}/api/sso/${provider.id}/callback` : null;
  };
  /** Public origin for Gate SSO admin callback URLs (prefers current public HTTPS host, falls back to PUBLIC_HOST or localhost). */
  const gateSsoOrigin = (req: FastifyRequest): string => {
    const host = requestHost(req);
    if (isPublicHost(host)) return `https://${host}`;
    if (PUBLIC_HOSTS[0]) return `https://${PUBLIC_HOSTS[0]}`;
    const rp = relyingParty(req);
    const webOrigin = rp ? (Array.isArray(rp.origin) ? rp.origin[0] : rp.origin) : null;
    return webOrigin || localhostOrigin();
  };
  /** Base SSO callback URL displayed in Gate SSO admin DTOs (`${publicOrigin}/api/sso`). */
  const gateSsoCallbackBaseUrl = (req: FastifyRequest): string => `${gateSsoOrigin(req)}/api/sso`;
  /** Deduplicated callback URIs for a gate SSO provider (verified custom domain first if present, plus request/hub callback). */
  function gateSsoRedirectUris(
    req: FastifyRequest,
    gatePhone: string,
    providerId: string,
  ): string[] {
    const targetPhone = dk.phoneDigits(gatePhone);
    const customDomain = verifiedDomainOf(targetPhone);
    const reqOrigin = gateSsoOrigin(req);
    const reqHostGate = hostGatePhone(req);
    const includeReqOrigin = reqHostGate === null || reqHostGate === targetPhone;
    const hubOrigin = PUBLIC_HOSTS[0] ? `https://${PUBLIC_HOSTS[0]}` : null;
    const origins = [
      ...(customDomain ? [`https://${customDomain}`] : []),
      ...(includeReqOrigin ? [reqOrigin] : []),
      ...(hubOrigin ? [hubOrigin] : []),
    ];
    if (!origins.length) origins.push(localhostOrigin());
    return [...new Set(origins)].map((origin) => `${origin}/api/sso/${providerId}/callback`);
  }
  /** Redirect URI displayed in Gate SSO admin DTOs. */
  const gateSsoRedirectUri = (
    req: FastifyRequest,
    providerId: string,
    gatePhone?: string,
  ): string =>
    gatePhone
      ? (gateSsoRedirectUris(req, gatePhone, providerId)[0] ??
        `${gateSsoCallbackBaseUrl(req)}/${providerId}/callback`)
      : `${gateSsoCallbackBaseUrl(req)}/${providerId}/callback`;
  const isPublic = (req: FastifyRequest) => isPublicHost(requestHost(req));
  /**
   * Cookie options for @fastify/cookie: session cookie is SameSite=Strict; SSO binding cookie is SameSite=Lax (cross-site callback).
   *
   * @param req - Incoming Fastify request.
   * @returns `CookieSerializeOptions` result.
   */
  const sessionCookieOpts = (req: FastifyRequest): CookieSerializeOptions => ({
    httpOnly: true,
    sameSite: 'strict',
    path: '/',
    secure: isPublic(req),
  });
  const ssoCookieOpts = (req: FastifyRequest, maxAge?: number): CookieSerializeOptions => ({
    httpOnly: true,
    sameSite: 'lax',
    path: '/api/sso',
    secure: isPublic(req),
    ...(maxAge !== undefined && { maxAge }),
  });
  const socialCookieOpts = (
    req: FastifyRequest,
    { maxAge, sameSite }: { maxAge?: number; sameSite?: 'lax' | 'none' } = {},
  ): CookieSerializeOptions => {
    const secure = isPublic(req);
    const effectiveSameSite: 'lax' | 'none' = sameSite === 'none' && secure ? 'none' : 'lax';
    return {
      httpOnly: true,
      sameSite: effectiveSameSite,
      path: '/api/social',
      secure,
      ...(maxAge !== undefined && { maxAge }),
    };
  };
  /**
   * Confirms a sensitive change with the current password, checked like a sign-in (5 wrong tries pause it); accounts with
   * no password (single sign-on) aren't asked. Returns the refusal, or null.
   *
   * @param username - Local account username.
   * @param given - Unvalidated caller input.
   * @returns Promise resolving to `Reply | null`.
   * @throws Error when validation or the underlying operation fails.
   */
  async function confirmOwnPassword(username: string, given: unknown): Promise<Reply | null> {
    const user = await dk.getUser(store, username);
    if (!user || !user.hasPassword) return null;
    const takeBack = await countTry([[`me:${username}`, MAX_FAILED_SIGN_INS]]);
    if (!takeBack)
      return [
        429,
        { error: `Too many wrong passwords. Try again in ${SIGN_IN_WINDOW_MS / 60000} minutes.` },
      ];
    let right: boolean;
    try {
      right = await dk.checkOwnPassword(store, username, given);
    } catch (err) {
      await takeBack();
      throw err;
    }
    if (!right) return [403, { error: 'Your password is wrong' }];
    await takeBack();
    return null;
  }
  /**
   * Why the account can't use a password (linked to a provider with passwords: false), or null.
   *
   * @param username - Local account username.
   * @returns Promise resolving to `string | null`.
   */
  async function passwordOff(username: string): Promise<string | null> {
    const by = await dk.passwordBlockers(store, username, allSsoProviders());
    return by.length
      ? `Your account signs in with ${by.join(' or ')}; password sign-in is turned off for it`
      : null;
  }
  /** Re-verifies an open SSE client's cookie/native session or API key and gate access. */
  async function verifySseAuth(
    req: FastifyRequest,
    gate: Gate,
    verifyAccess?: () => Promise<boolean>,
    requireStaff = false,
  ): Promise<boolean> {
    try {
      const authHeader = req.headers.authorization;
      if (authHeader !== undefined) {
        const bearer = /^Bearer\s+(\S+)$/i.exec(authHeader);
        const token = bearer?.[1];
        if (!token) return false;
        if (!token.startsWith(NATIVE_SESSION_PREFIX)) {
          const apiKey = await dk.findApiKey(store, token);
          if (!apiKey || apiKey.phone !== gate.phoneNumber || apiKey.role !== gate.role) {
            return false;
          }
          return !requireStaff || apiKey.role !== 'resident';
        }
        const nativeSession = await sessionFromToken(token.slice(NATIVE_SESSION_PREFIX.length));
        if (!nativeSession || nativeSession.oauthClientType === 'mcp') return false;
        const role = await dk.accessOf(store, gate.phoneNumber, nativeSession.user);
        if (!role || role !== gate.role || (requireStaff && role === 'resident')) return false;
        return verifyAccess ? await verifyAccess() : true;
      }
      const cookieSession = await currentSession(req);
      if (!cookieSession) return false;
      const role = await dk.accessOf(store, gate.phoneNumber, cookieSession.user);
      if (!role || role !== gate.role || (requireStaff && role === 'resident')) return false;
      return verifyAccess ? await verifyAccess() : true;
    } catch (err) {
      const status = err && typeof err === 'object' && 'status' in err ? Number(err.status) : 0;
      if (status === 401 || status === 403 || status === 404) return false;
      throw err;
    }
  }

  /** Opens a hijacked SSE stream with periodic auth/access re-verification and immediate user-revocation close. */
  function openSseStream(opts: OpenSseOptions): undefined {
    opts.reply.hijack();
    const raw = opts.reply.raw;
    raw.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
      'X-Content-Type-Options': 'nosniff',
    });
    raw.flushHeaders?.();
    const writeEvent = (eventName: string, payload: unknown) => {
      if (raw.writableEnded || raw.destroyed) return;
      raw.write(`event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`);
    };
    let closed = false;
    let unsubscribe = opts.unsubscribe ?? (() => {});
    let ticks = 0;
    const cleanup = () => {
      if (closed) return;
      closed = true;
      clearInterval(keepalive);
      unsubscribe();
      if (!raw.writableEnded) raw.end();
    };
    const keepalive = setInterval(() => {
      if (raw.writableEnded || raw.destroyed) {
        cleanup();
        return;
      }
      raw.write(': keepalive\n\n');
      if (++ticks % 4 === 0) {
        const check = verifySseAuth(opts.req, opts.gate, opts.verifyAccess, opts.requireStaff)
          .then((ok) => {
            if (!ok) cleanup();
          })
          .catch((err) => {
            logger('api').warn`SSE access re-check failed transiently: ${(err as Error).message}`;
          });
        gateEvents.trackAuthCheck(check);
      }
    }, 25_000);
    keepalive.unref();
    opts.onCloseReady?.(cleanup);
    if (!opts.unsubscribe) {
      unsubscribe = gateEvents.subscribe(
        opts.gate.phoneNumber,
        (ev) => opts.onEvent(ev, writeEvent),
        {
          account: opts.account,
          user: opts.session.apiKey ? `api-id:${opts.session.apiKey.id}` : opts.session.user,
          close: cleanup,
        },
      );
    }
    opts.req.raw.on('close', cleanup);
    raw.on('close', cleanup);
    opts.onStart(writeEvent);
    return undefined;
  }

  return {
    get SSO() {
      return allSsoProviders();
    },
    get NO_PASSKEY_SITE() {
      return `Passkeys work only over HTTPS on a configured domain or at ${localhostOrigin()}`;
    },
    get NO_SOCIAL_SITE() {
      return `Social sign-in works only over HTTPS on a configured domain or at ${localhostOrigin()}`;
    },
    get NO_SSO_SITE() {
      return `Single sign-on works only over HTTPS on a configured domain or at ${localhostOrigin()}`;
    },
    approvals,
    pushApprovals,
    biometricChallenges,
    reauthNeed,
    RESET_PER_ACCOUNT,
    PER_ADDRESS,
    overLimit,
    clientIp,
    newSetupCode,
    setupCodeMatches,
    endSetup,
    oneSetupAtATime,
    clearFailedSignIn,
    signInKeys,
    countTry,
    clearFailures,
    sweepSessions,
    sessionFromToken,
    sessionClientFor,
    sessionTokenFor,
    NATIVE_SESSION_PREFIX,
    currentSession,
    hasStrongStepUp: (session: Session): boolean => hasStrongStepUp(session, STEP_UP_MS),
    strongUntil,
    stepUpUntil,
    markPasswordStepUp,
    clearPasswordStepUp,
    stepUpRefusal,
    reauthRefusal,
    meReply,
    relyingParty,
    isPublic,
    reloadDomains,
    isInternalRequest,
    isPublicHost,
    isAllowedHost,
    isAllowedOrigin,
    gatePhoneForHost,
    hostGatePhone,
    verifiedDomainOf,
    allAllowedPublicHosts,
    verifiedDomainsSnapshot,
    reloadSso,
    allSsoProviders,
    loginSsoList,
    providerOf,
    ssoFlows,
    ssoRedirect,
    gateSsoCallbackBaseUrl,
    gateSsoRedirectUri,
    gateSsoRedirectUris,
    socialFlows,
    socialProviders,
    socialProviderOf,
    originForAllowedHost,
    socialHubOrigin,
    sessionCookieOpts,
    ssoCookieOpts,
    socialCookieOpts,
    confirmOwnPassword,
    passwordOff,
    verifySseAuth,
    openSseStream,
  };
}
