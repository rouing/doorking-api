/**
 * @module web/routes/auth
 *
 * Sign-in: password, first account, email links, passkeys, step-up and single sign-on.
 */
import type { FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import * as dk from '../../index.ts';
import { requestHost } from '../auth.ts';
import { parseInput, type Route, route } from '../routing.ts';
import type { Modules } from '../modules.ts';
import type { Body, Reply } from '../context.ts';
import { logger } from '../../src/logging.ts';
import {
  sessionExpiryIso,
  sessionIdOf,
  type SessionClient,
  type SessionTimeouts,
} from '../../src/users.ts';

const AuthLookupBodySchema = z.object({
  identifier: z
    .string({ message: 'Identifier is required' })
    .trim()
    .min(1, 'Identifier is required')
    .max(254, 'Identifier is too long'),
});

type AuditLogin = (
  req: FastifyRequest,
  entry: Omit<Parameters<typeof dk.recordLoginAudit>[1], 'ip' | 'userAgent'>,
) => Promise<void>;

const RETURN_TO_ALLOWLIST_RE = /^\/(?:oauth\/consent|api\/oauth\/alexa\/consent)\/[0-9a-f]{32}$/;

/** Returns a validated same-origin OAuth consent return path from `dk_return_to`, or null. */
export function readAllowedReturnTo(req: FastifyRequest): string | null {
  const raw = String(req.cookies?.dk_return_to || '');
  if (!raw) return null;
  let decoded: string;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    decoded = raw;
  }
  return RETURN_TO_ALLOWLIST_RE.test(decoded) ? decoded : null;
}

/**
 * Auth routes.
 *
 * @param modules - Composed server modules (`context`, `auth`, `mail`, `editing`, `snapshots`, `jobs`).
 * @returns Registered route definitions for this area.
 */
export function authRoutes(modules: Modules): Route[] {
  const { logged, store } = modules.context;
  const { clientIp } = modules.auth;
  const onAuditErr = logged('session', 'Login audit write failed');
  const auditLogin: AuditLogin = async (req, entry) => {
    try {
      const role =
        entry.role !== undefined
          ? entry.role
          : entry.username
            ? (await dk.isResidentOnlyUser(store, entry.username))
              ? 'resident'
              : 'staff'
            : null;
      let gatePhone = entry.gatePhone ?? modules.auth.hostGatePhone(req) ?? null;
      if (!gatePhone && entry.username) {
        const gates = await dk.userGates(store, entry.username);
        if (gates.length === 1 && gates[0]) gatePhone = gates[0].phoneNumber;
      }
      await dk.recordLoginAudit(store, {
        ...entry,
        gatePhone,
        role,
        ip: clientIp(req),
        userAgent: String(req.headers['user-agent'] || ''),
      });
    } catch (err) {
      onAuditErr(err);
    }
  };
  return [
    ...sessionRoutes(modules, auditLogin),
    ...emailLinkRoutes(modules, auditLogin),
    ...passkeyRoutes(modules, auditLogin),
    ...ssoRoutes(modules, auditLogin),
    ...socialRoutes(modules, auditLogin),
  ];
}

/**
 * Signing in and out with a password, and the first account.
 *
 * @param modules - Composed server modules (`context`, `auth`, `mail`, `editing`, `snapshots`, `jobs`).
 * @returns Registered route definitions for this area.
 */
function sessionRoutes(modules: Modules, auditLogin: AuditLogin): Route[] {
  const {
    config,
    defaults,
    eligibleSocialResidentGates,
    gateEvents,
    gateInfo,
    isSocialResidentGateEligible,
    mailer,
    permittedRelaysForUser,
    prefsOf,
    SIGN_IN_WINDOW_MS,
    store,
  } = modules.context;
  // The board profile choices a client offers (MemPLUS needs no list: Not set / On / Off where supportsMemPlus is true).
  const boardModels = dk.SYSTEM_FAMILIES.flatMap((systemFamily) =>
    dk.getFamilyAdapter(systemFamily).models.map(({ model }) => ({ model, systemFamily })),
  );
  const boardRevisions = Array.from({ length: 26 }, (_, i) => String.fromCharCode(0x41 + i));
  const {
    allSsoProviders,
    clearFailedSignIn,
    clearPasswordStepUp,
    clientIp,
    countTry,
    endSetup,
    gatePhoneForHost,
    hostGatePhone,
    isAllowedOrigin,
    isInternalRequest,
    loginSsoList,
    oneSetupAtATime,
    passwordOff,
    sessionClientFor,
    sessionCookieOpts,
    sessionTokenFor,
    setupCodeMatches,
    signInKeys,
    socialProviders,
    stepUpRefusal,
    stepUpUntil,
    strongUntil,
  } = modules.auth;
  async function initialGateFor(req: FastifyRequest, username: string): Promise<string | null> {
    const bound = hostGatePhone(req);
    if (!bound) return null;
    return (await dk.accessOf(store, bound, username)) ? bound : null;
  }
  /**
   * The first account (see POST /api/setup).
   *
   * @param body - Parsed JSON request body.
   * @param req - Incoming Fastify request.
   * @param reply - Fastify reply object.
   * @returns HTTP `[status, body]` reply tuple.
   */
  async function createFirstAccount(
    body: Body,
    req: FastifyRequest,
    reply: FastifyReply,
  ): Promise<Reply> {
    if ((await dk.userCount(store)) > 0)
      return [409, { error: 'Setup is already done. Sign in instead.' }];
    if (!setupCodeMatches(body.setupCode)) {
      logger('session').warn('First-account setup refused: wrong setup code');
      return [
        403,
        {
          error:
            "Wrong setup code. It is printed in the server's log (journalctl -u doorking) when the server starts.",
        },
      ];
    }
    const user = await dk.createUser(store, {
      username: body.username,
      password: body.password,
      email: body.email,
      createdBy: 'setup',
      mustChangePassword: false,
      isServerAdmin: true,
    });
    const adopted = await dk.adoptAdminlessGates(store, user.username);
    const tok = await dk.createSession(store, user.username, { client: sessionClientFor(req) });
    endSetup();
    logger('session')
      .info`First account ${user.username} created (admin of ${adopted.length} gate(s))`;
    reply.setCookie('sid', tok, sessionCookieOpts(req));
    return [201, { ok: true, gates: adopted.length, ...sessionTokenFor(req, tok) }];
  }

  const publicAppsInfo = () => ({
    androidPlayUrl: config.apps.androidPlayUrl,
    androidDownloadUrl: config.android.apkPath ? '/download' : '',
    windowsStoreUrl: config.apps.windowsStoreUrl,
    windowsDownloadUrl: config.apps.windowsDownloadUrl,
  });

  const sessionTimeouts = (): SessionTimeouts => ({
    idleMs: config.security.sessionIdleMinutes * 60_000,
    maxAgeMs: config.security.sessionMaxHours * 3_600_000,
    nativeIdleMs: config.security.nativeSessionIdleDays * 86_400_000,
    nativeMaxAgeMs: config.security.nativeSessionMaxDays * 86_400_000,
  });

  const transportsInfo = (): dk.TransportsInfo => ({
    networkEnabled: config.transports.network.enabled,
    allowedPorts: config.transports.network.enabled
      ? [...config.transports.network.allowedPorts]
      : [],
    serialEnabled: config.transports.serial.enabled,
    bridgeEnabled: config.transports.bridge.enabled,
    bridgeHost:
      config.transports.bridge.enabled && config.server.publicHost
        ? config.server.publicHost
        : null,
    radioUpdateEnabled: false,
  });

  const resolveSessionBranding = async (
    req: FastifyRequest,
  ): Promise<{
    branding: dk.GateBranding | null;
    gatePhone: string | null;
    hostBound: boolean;
  }> => {
    const boundPhone = hostGatePhone(req);
    if (boundPhone) {
      return {
        branding: await dk.getGateBranding(store, boundPhone),
        gatePhone: boundPhone,
        hostBound: true,
      };
    }
    const query = req.query as Record<string, unknown> | undefined;
    if (isInternalRequest(req)) {
      const rawDomain = query?.domain;
      if (typeof rawDomain === 'string' && rawDomain.trim()) {
        const domPhone = gatePhoneForHost(rawDomain);
        if (domPhone) {
          return {
            branding: await dk.getGateBranding(store, domPhone),
            gatePhone: domPhone,
            hostBound: true,
          };
        }
      }
    }
    const rawGate = query?.gate;
    if (typeof rawGate === 'string') {
      const slug = rawGate.trim().toLowerCase();
      if (dk.SLUG_RE.test(slug)) {
        const [branding, gatePhone] = await Promise.all([
          dk.getGateBrandingBySlug(store, slug),
          dk.getGatePhoneBySlug(store, slug),
        ]);
        return { branding, gatePhone, hostBound: false };
      }
    }
    return { branding: await dk.getSingleGateBranding(store), gatePhone: null, hostBound: false };
  };

  const publicSocialForGate = async (
    gatePhone: string | null,
  ): Promise<dk.PublicSocialProviderInfo[]> => {
    const providers = socialProviders();
    if (!providers.length) return [];
    if (gatePhone && !(await dk.isGateSocialLoginEnabled(store, gatePhone))) return [];
    return providers.map(dk.toPublicSocialInfo);
  };

  return [
    // Session: sign in with a local account; the sid cookie authenticates every later call. setup: no account exists
    // yet (POST /api/setup creates the first one).
    route('GET', '/api/session', 'public', async ({ session, req }) => {
      const apps = publicAppsInfo();
      if (!session) {
        const { branding, gatePhone, hostBound } = await resolveSessionBranding(req);
        const social = await publicSocialForGate(gatePhone);
        return [
          200,
          {
            loggedIn: false,
            emailEnabled: Boolean(mailer),
            sso: loginSsoList(gatePhone, { hostBound }),
            social,
            apps,
            branding,
            ...((await dk.userCount(store)) === 0 && { setup: true }),
          },
        ];
      }
      const user = await dk.getUser(store, session.user);
      if (!user) {
        const { branding, gatePhone, hostBound } = await resolveSessionBranding(req);
        const social = await publicSocialForGate(gatePhone);
        return [
          200,
          {
            loggedIn: false,
            emailEnabled: Boolean(mailer),
            sso: loginSsoList(gatePhone, { hostBound }),
            social,
            apps,
            branding,
          },
        ];
      }
      const isSocialSession = session.authClass === 'social_resident';
      const rawOpen = session.gate ? await dk.accessOf(store, session.gate, session.user) : null;
      const open =
        rawOpen &&
        (!isSocialSession ||
          (session.gate && (await isSocialResidentGateEligible(user.username, session.gate))))
          ? rawOpen
          : null;
      const rec = open && session.gate ? await dk.getGate(store, session.gate) : null;
      const actualResidentOnly = await dk.isResidentOnlyUser(store, user.username);
      const isResidentOnly = actualResidentOnly || isSocialSession;
      const hasHiddenStaffGates = isSocialSession && !actualResidentOnly;
      const accountSecurityLocked = isSocialSession;
      let ssoForUser: dk.SsoProviderInfo[] = [];
      if (!isResidentOnly) {
        const staffPhones = new Set(
          (await dk.userGates(store, user.username))
            .filter((g) => g.role !== 'resident')
            .map((g) => dk.phoneDigits(g.phoneNumber)),
        );
        ssoForUser = allSsoProviders()
          .filter((p) => staffPhones.has(dk.phoneDigits(p.scopePhone)))
          .map(dk.toPublicSsoInfo);
      }
      let hasPortalUnit = false;
      let effectivePhone = user.phone;
      if (rec && open) {
        const portalPrefs = dk.normalizeResidentPortalPrefs(
          (await prefsOf(rec.phoneNumber)).residentPortal,
          rec.systemFamily,
        );
        if (portalPrefs.enabled) {
          const ownedCodes = await dk.ownedPortalUnits(store, rec.phoneNumber, user.username);
          hasPortalUnit = ownedCodes.length > 0;
          if (!effectivePhone && ownedCodes.length) {
            const working = await dk.loadWorkingState(store, rec.phoneNumber);
            const firstUnit = (working?.state.residents || []).find(
              (r) => dk.noteKey(r.directoryCode) === ownedCodes[0],
            );
            const rawUnitPhone = firstUnit
              ? `${firstUnit.areaCode || ''}${firstUnit.phone || ''}`
              : '';
            const parsed = rawUnitPhone
              ? dk
                  .getFamilyAdapter(rec.systemFamily)
                  .directory.phoneFields(rawUnitPhone, { keepLeadingOne: true })
              : null;
            const digits = parsed
              ? `${parsed.areaCode}${parsed.phone}`.replace(/\D/g, '')
              : rawUnitPhone.replace(/\D/g, '');
            if (digits) effectivePhone = digits.length === 10 ? `+1${digits}` : digits;
          }
        }
      }
      const strongAt = strongUntil(session);
      const [hasPasskey, gateCount, pendingShareInviteCount, resolvedGate, currentRow] =
        await Promise.all([
          dk.listPasskeys(store, user.username).then((keys) => keys.length > 0),
          dk.verifiedGateCount(store),
          dk.countPendingShareInvites(store, user.username),
          rec && open ? gateInfo({ ...rec, role: open }) : Promise.resolve(null),
          !session.apiKey && session.tokenHash
            ? dk.one<{ client?: string | null; created_at: string; last_seen: string }>(
                store,
                'SELECT client, created_at, last_seen FROM sessions WHERE token_hash = $1',
                [session.tokenHash],
              )
            : Promise.resolve(null),
        ]);
      const sessionClient: SessionClient =
        currentRow?.client === 'native' ? 'native' : currentRow?.client === 'wear' ? 'wear' : 'web';
      const expiresAt = currentRow
        ? sessionExpiryIso(
            {
              client: sessionClient,
              createdAt: new Date(currentRow.created_at).getTime(),
              lastSeen: new Date(currentRow.last_seen).getTime(),
            },
            sessionTimeouts(),
          )
        : null;
      return [
        200,
        {
          loggedIn: true,
          user: user.username,
          email: user.email,
          pendingEmail: user.pendingEmail,
          phone: effectivePhone,
          dark: user.dark,
          notifyAccess: user.notifyAccess,
          notifyAlerts: user.notifyAlerts,
          alertPrefs: user.alertPrefs,
          mustChangePassword: session.mustChangePassword,
          emailEnabled: Boolean(mailer),
          sso: ssoForUser,
          social: socialProviders().map(dk.toPublicSocialInfo),
          apps,
          branding: null,
          hubOrigin: dk.hubOriginForConfig(config),
          verifiedGateCount: gateCount,
          hasPassword: user.hasPassword,
          passwordAllowed: !(await passwordOff(user.username)),
          hasPasskey,
          stepUpMinutes: config.security.stepUpMinutes,
          strongUntil: strongAt ? new Date(strongAt).toISOString() : null,
          expiresAt,
          authClass: session.authClass,
          accountSecurityLocked,
          hasHiddenStaffGates,
          isServerAdmin: user.isServerAdmin,
          pendingShareInviteCount,
          isResidentOnly,
          hasPortalUnit,
          ...(!isResidentOnly && { transports: transportsInfo() }),
          ...(session.mcpGrant && { mcpGrant: session.mcpGrant }),
          gate: resolvedGate,
          defaults,
          boardModels,
          boardRevisions,
          holidayList: dk.FIXED_HOLIDAYS,
        },
      ];
    }),

    // Pre-login dynamic branding & staff-only SSO discovery: always returns 200 { branding, providers, ssoRequired }.
    route('POST', '/api/auth/lookup', 'public', async ({ body, req }) => {
      const { identifier } = parseInput(AuthLookupBodySchema, body);
      const ip = clientIp(req);
      const allowed = await countTry([
        [`lookup-ip:${ip}`, 30],
        [`lookup-id:${identifier.toLowerCase()}`, 15],
      ]);
      if (!allowed) return [429, { error: 'Too many requests. Wait a moment and try again.' }];
      const boundPhone = hostGatePhone(req);
      const candidateProviders = boundPhone
        ? allSsoProviders().filter(
            (p) => dk.phoneDigits(p.scopePhone) === dk.phoneDigits(boundPhone),
          )
        : allSsoProviders();
      const [branding, { providers, ssoRequired }] = await Promise.all([
        boundPhone
          ? dk.getGateBranding(store, boundPhone)
          : dk.getUserSingleGateBranding(store, identifier),
        dk.discoverStaffSso(store, identifier, candidateProviders),
      ]);
      return [200, { branding, providers, ssoRequired }];
    }),

    // Dedicated staff-only pre-auth SSO discovery endpoint (residents always receive providers: [], ssoRequired: false).
    route('POST', '/api/sso/discover', 'public', async ({ body, req }) => {
      const { identifier } = parseInput(AuthLookupBodySchema, body);
      const ip = clientIp(req);
      const allowed = await countTry([
        [`sso-discover-ip:${ip}`, 30],
        [`sso-discover-id:${identifier.toLowerCase()}`, 15],
      ]);
      if (!allowed) return [429, { error: 'Too many requests. Wait a moment and try again.' }];
      const boundPhone = hostGatePhone(req);
      const candidateProviders = boundPhone
        ? allSsoProviders().filter(
            (p) => dk.phoneDigits(p.scopePhone) === dk.phoneDigits(boundPhone),
          )
        : allSsoProviders();
      const { providers, ssoRequired } = await dk.discoverStaffSso(
        store,
        identifier,
        candidateProviders,
      );
      return [200, { providers, ssoRequired }];
    }),

    route('POST', '/api/session', 'public', async ({ body, req, reply }) => {
      const user = dk.bodyText(body.user, 'user').trim();
      const password = dk.bodyText(body.password, 'password');
      if (!user || !password) return [400, { error: 'Username and password are required' }];
      const key = user.toLowerCase();
      const ip = clientIp(req);
      const matched = (await dk.getUser(store, key)) || (await dk.findUserByEmail(store, key));
      const rateKey = matched ? matched.username : key;
      const keys = signInKeys(rateKey, ip);
      const recordPasswordAudit = (
        outcome: 'rate_limited' | 'failed' | 'success',
        reason?: string,
        target = matched,
      ) =>
        auditLogin(req, {
          username: target?.username || null,
          identifier: target ? key : 'unknown',
          method: 'password',
          outcome,
          ...(reason && { reason }),
        });
      const takeBack = await countTry(keys);
      if (!takeBack) {
        await recordPasswordAudit('rate_limited', 'Too many failed tries');
        logger('session')
          .warn`Sign-in for ${matched?.username || 'an unknown username'} refused after too many failed tries (${ip})`;
        return [
          429,
          { error: `Too many failed sign-ins. Try again in ${SIGN_IN_WINDOW_MS / 60000} minutes.` },
        ];
      }
      let account: dk.User | null;
      try {
        account = await dk.authenticate(store, user, password, passwordOff);
      } catch (err) {
        await takeBack();
        throw err;
      }
      if (!account) {
        await recordPasswordAudit('failed', 'Wrong username/email or password');
        logger('session')
          .warn`Sign-in for ${matched?.username || 'an unknown username'} refused: wrong username or password (${ip})`;
        return [
          401,
          {
            error: `Wrong username or password${allSsoProviders().length ? '. Accounts that sign in with a work account use its button.' : ''}`,
          },
        ];
      }
      await takeBack();
      await clearFailedSignIn(rateKey, ip);
      const tok = await dk.createSession(store, account.username, {
        client: sessionClientFor(req),
        gate: await initialGateFor(req, account.username),
      });
      await recordPasswordAudit('success', undefined, account);
      logger('session').info`${account.username} signed in`;
      reply.setCookie('sid', tok, sessionCookieOpts(req));
      return [200, { ok: true, ...sessionTokenFor(req, tok) }];
    }),

    route('DELETE', '/api/session', 'public', async ({ session, req, reply, body }) => {
      if (session) {
        const bioKeyId = typeof body?.biometricKeyId === 'string' ? body.biometricKeyId.trim() : '';
        if (bioKeyId && !session.mcpGrant) {
          const removed = await dk.deleteBiometricKey(store, session.user, bioKeyId);
          if (removed)
            logger('session')
              .info`${session.user} removed hardware biometric key ${bioKeyId} on sign-out`;
        }
        await dk.deleteSession(store, session.tokenHash);
        await clearPasswordStepUp(session.tokenHash);
        gateEvents.closeForUser(session.user);
        logger('session').info`${session.user} signed out`;
      }
      reply.clearCookie('sid', sessionCookieOpts(req));
      return [200, { ok: true }];
    }),

    // Mints an independent long-lived native Bearer token for an already-authenticated user session
    // (used by same-origin OAuth consent flows such as doorking-mcp after Passkey, SSO, or password sign-in).
    // Persists validated per-relay and scope restrictions (`mcpGrant`) directly on the session row.
    route(
      'POST',
      '/api/session/mint-bearer',
      'user',
      async ({ session, body }) => {
        if (session.mcpGrant) {
          return [403, { error: 'Delegated AI client tokens cannot mint new tokens.' }];
        }
        const isSocialSession = session.authClass === 'social_resident';
        const isResidentOnly = await dk.isResidentOnlyUser(store, session.user);
        const clientName =
          dk.bodyText(body.clientName, 'clientName').trim().slice(0, 80) || 'AI Client';
        const rawScopes = Array.isArray(body.scopes)
          ? body.scopes.map(String)
          : isSocialSession
            ? []
            : ['doorking:read'];
        let scopes: string[];
        if (isSocialSession) {
          if (!rawScopes.length || rawScopes.some((s) => s !== 'doorking:portal')) {
            return [
              403,
              {
                error:
                  'Social sign-in sessions can only mint Resident Portal (doorking:portal) tokens.',
              },
            ];
          }
          scopes = ['doorking:portal'];
        } else {
          const allowedScopes = rawScopes.filter((s) => {
            if (s === 'doorking:stage' || s === 'doorking:physical') return !isResidentOnly;
            return s === 'doorking:read' || s === 'doorking:portal';
          });
          scopes = allowedScopes.length ? [...new Set(allowedScopes)] : ['doorking:read'];
          if (scopes.includes('doorking:physical') || scopes.includes('doorking:stage')) {
            if (!stepUpUntil(session)) return await stepUpRefusal(session);
          }
        }

        // Intersect requested per-gate relay grants strictly with what this user is authorized to open.
        const gates = isSocialSession
          ? await eligibleSocialResidentGates(session.user)
          : await dk.userGates(store, session.user);
        const rawRelays =
          body.relays && typeof body.relays === 'object' && !Array.isArray(body.relays)
            ? (body.relays as Record<string, unknown>)
            : {};
        const relays: Record<string, number[]> = {};
        for (const g of gates) {
          const wantedRaw = rawRelays[g.phoneNumber];
          if (!Array.isArray(wantedRaw) || !wantedRaw.length) continue;
          const wanted = wantedRaw.map((item) => dk.bodyInt(item, 'relays'));
          const permitted = await permittedRelaysForUser(g, g.role, session.user);
          const permittedSet = new Set(permitted);
          const granted = [...new Set(wanted.filter((r) => permittedSet.has(r)))].sort(
            (a, b) => a - b,
          );
          if (granted.length) relays[g.phoneNumber] = granted;
        }

        const rawOrigin = body.origin;
        let origin: string | undefined;
        if (rawOrigin !== undefined && rawOrigin !== null && rawOrigin !== '') {
          const normalizedOrigin = dk.normalizeMcpOrigin(rawOrigin);
          if (!normalizedOrigin || !isAllowedOrigin(normalizedOrigin)) {
            return [400, { error: 'Origin is not an allowed origin for this server.' }];
          }
          origin = normalizedOrigin;
        }

        const mcpGrant: dk.McpGrant = {
          clientName,
          scopes,
          relays,
          allowActivity: body.allowActivity === true,
          ...(origin ? { origin } : {}),
        };
        const tok = await dk.createSession(store, session.user, {
          client: 'native',
          mcpGrant,
          authClass: isSocialSession ? 'social_resident' : 'full',
        });
        const now = Date.now();
        const expiresAt = sessionExpiryIso(
          { client: 'native', createdAt: now, lastSeen: now },
          sessionTimeouts(),
        );
        logger('session')
          .info`${session.user} minted delegated MCP bearer session for ${clientName} (scopes: ${scopes.join(',')})`;
        return [200, { token: `dks_${tok}`, user: session.user, mcpGrant, expiresAt }];
      },
      { socialAllowed: 'all' },
    ),

    // Mints a distinct device-scoped Wear OS session sharing the native lifetime policy and preserving authClass.
    route(
      'POST',
      '/api/session/watch-token',
      'user',
      async ({ session }) => {
        if (session.mcpGrant) {
          return [403, { error: 'Delegated AI client tokens cannot mint watch tokens.' }];
        }
        const tok = await dk.createSession(store, session.user, {
          client: 'wear',
          gate: session.gate,
          authClass: session.authClass,
          signedInAt: session.signedInAt,
        });
        const now = Date.now();
        const sessionId = sessionIdOf(tok);
        const expiresAt = sessionExpiryIso(
          { client: 'wear', createdAt: now, lastSeen: now },
          sessionTimeouts(),
        );
        logger('session').info`${session.user} minted Wear OS session ${sessionId}`;
        return [200, { token: `dks_${tok}`, sessionId, expiresAt }];
      },
      { socialAllowed: 'all' },
    ),

    // First start only (no account yet): creates the first account, which becomes admin of every gate that has no
    // admin (gates moved over from DKS sign-in), and signs it in. { setupCode, username, password, email? }.
    route('POST', '/api/setup', 'public', async ({ body, req, reply }) => {
      return (
        (await oneSetupAtATime(() => createFirstAccount(body, req, reply))) ?? [
          409,
          { error: 'Setup is already running. Try again in a moment.' },
        ]
      );
    }),
  ];
}

/**
 * The email links: confirming an address, password reset and accepting an invitation.
 *
 * @param modules - Composed server modules (`context`, `auth`, `mail`, `editing`, `snapshots`, `jobs`).
 * @returns Registered route definitions for this area.
 */
function emailLinkRoutes(modules: Modules, auditLogin: AuditLogin): Route[] {
  const { APP, gateEvents, mailer, NO_EMAIL, store } = modules.context;
  const {
    clearFailures,
    clientIp,
    hostGatePhone,
    overLimit,
    passwordOff,
    PER_ADDRESS,
    RESET_PER_ACCOUNT,
    sessionClientFor,
    sessionCookieOpts,
    sessionTokenFor,
  } = modules.auth;
  const { mailTo, securityAlert, sendWelcome } = modules.mail;
  return [
    // Email links (public: they work without being signed in). verify { token }: confirms the address. Password reset:
    // request { identifier } (username or confirmed email; the reply is the same whether or not it exists), then
    // { token, password }. Invitation: check { token } -> { username }, then { token, password } (sets the password, confirms
    // the email and signs in).
    route('POST', '/api/email/verify', 'public', async ({ body }) => {
      const token = await dk.useToken(store, 'verify', body.token);
      if (!token)
        return [
          400,
          {
            error:
              'This confirmation link is invalid, used or expired. Ask for a new one in User Settings.',
          },
        ];
      const user = await dk.confirmEmail(store, token.username, token.data);
      logger('session').info`${user.username} confirmed their email`;
      return [200, { username: user.username, email: user.email }];
    }),
    // The reply is the same whether or not the account exists, and when a limit is reached (per client address, then per
    // account), so it can't be used to find accounts.
    route('POST', '/api/password-reset/request', 'public', async ({ req, body }) => {
      if (!mailer) return [503, { error: NO_EMAIL }];
      const id = dk.bodyText(body.identifier, 'identifier').trim().toLowerCase();
      if (!id) return [400, { error: 'Enter your username or email' }];
      const reply: Reply = [
        200,
        {
          ok: true,
          message:
            'If that account exists and has a confirmed email, a reset link is on its way. It works for 1 hour.',
        },
      ];
      const ip = clientIp(req);
      if (await overLimit(dk.addressRateKey('reset', ip), PER_ADDRESS)) {
        logger('session').warn`Password reset not sent: too many requests from ${ip}`;
        return reply;
      }
      const found = await dk.userForReset(store, id);
      const user = found && !(await passwordOff(found.username)) ? found : null;
      if (user && (await overLimit(`reset-account:${user.username}`, RESET_PER_ACCOUNT))) {
        logger('session').warn`Password reset for ${user.username} not sent: too many requests`;
        return reply;
      }
      if (!user) {
        logger('session').info`Password reset for "${id}": no account with a confirmed email`;
        return reply;
      }
      await mailTo(
        user.email,
        dk.messages.reset(APP, user.username, await dk.createToken(store, 'reset', user.username)),
        'reset',
      );
      logger('session').info`Password reset link sent to ${user.username}`;
      return reply;
    }),
    route('POST', '/api/password-reset', 'public', async ({ body }) => {
      dk.checkPassword(body.password);
      const token = await dk.useToken(store, 'reset', body.token);
      if (!token)
        return [400, { error: 'This reset link is invalid, used or expired. Ask for a new one.' }];
      const off = await passwordOff(token.username);
      if (off) return [403, { error: off }];
      await dk.setPassword(store, token.username, body.password, { byEmail: true });
      gateEvents.closeForUser(token.username);
      await clearFailures(token.username);
      await securityAlert(token.username, 'Your password was reset');
      logger('session').info`${token.username} reset their password with an email link`;
      return [200, { username: token.username }];
    }),
    route('POST', '/api/invite/check', 'public', async ({ req, body }) => {
      const token = await dk.peekToken(store, 'invite', body.token);
      if (!token)
        return [
          400,
          {
            error:
              'This invitation link is invalid, used or expired. Ask the gate admin to send a new one.',
          },
        ];
      const parsed = dk.parseInviteData(token.data);
      if (!parsed)
        return [
          400,
          {
            error:
              'This invitation link is invalid, used or expired. Ask the gate admin to send a new one.',
          },
        ];
      const user = await dk.getUser(store, token.username);
      const isResident =
        parsed.kind === 'resident' || (await dk.isResidentOnlyUser(store, token.username));
      let allowSocialLogin = false;
      if (
        parsed.kind === 'resident' &&
        (await dk.isResidentOnlyUser(store, token.username)) &&
        modules.auth.socialProviders().length > 0
      ) {
        const invitePhone = dk.phoneDigits(parsed.phone);
        const bound = hostGatePhone(req);
        if (invitePhone && (!bound || bound === invitePhone)) {
          allowSocialLogin = await dk.isGateSocialLoginEnabled(store, invitePhone);
        }
      }
      return [
        200,
        {
          username: token.username,
          email: parsed.email || user?.pendingEmail || user?.email || '',
          isResident,
          allowSocialLogin,
        },
      ];
    }),
    route('POST', '/api/invite', 'public', async ({ req, reply, body }) => {
      dk.checkPassword(body.password);
      const token = await dk.useToken(store, 'invite', body.token);
      if (!token)
        return [
          400,
          {
            error:
              'This invitation link is invalid, used or expired. Ask the gate admin to send a new one.',
          },
        ];
      const parsed = dk.parseInviteData(token.data);
      if (!parsed)
        return [
          400,
          {
            error:
              'This invitation link is invalid, used or expired. Ask the gate admin to send a new one.',
          },
        ];
      const user = await dk.acceptInvite(store, token.username, body.password, parsed.email);
      await dk.recordSignIn(store, user.username);
      const boundPhone = hostGatePhone(req);
      const initialGate =
        boundPhone && (await dk.accessOf(store, boundPhone, user.username)) ? boundPhone : null;
      const tok = await dk.createSession(store, user.username, {
        client: sessionClientFor(req),
        gate: initialGate,
      });
      await auditLogin(req, {
        username: user.username,
        identifier: user.email || user.username,
        method: 'invite',
        outcome: 'success',
      });
      const isResident =
        parsed.kind === 'resident' || (await dk.isResidentOnlyUser(store, user.username));
      await sendWelcome(user.username, { phone: parsed.phone, isResident });
      logger('session').info`${user.username} accepted their invitation and signed in`;
      reply.setCookie('sid', tok, sessionCookieOpts(req));
      return [200, { ok: true, ...sessionTokenFor(req, tok) }];
    }),
  ];
}

/**
 * Signing in with a passkey, and confirming with one (step-up).
 *
 * @param modules - Composed server modules (`context`, `auth`, `mail`, `editing`, `snapshots`, `jobs`).
 * @returns Registered route definitions for this area.
 */
function passkeyRoutes(modules: Modules, auditLogin: AuditLogin): Route[] {
  const { STEP_UP_MS, store } = modules.context;
  const {
    biometricChallenges,
    clientIp,
    confirmOwnPassword,
    hostGatePhone,
    markPasswordStepUp,
    overLimit,
    passwordOff,
    PER_ADDRESS,
    relyingParty,
    sessionClientFor,
    sessionCookieOpts,
    sessionTokenFor,
  } = modules.auth;
  return [
    // Passkey sign-in: POST options (no username: the browser offers this site's passkeys, also in the username box's
    // suggestions), then POST session { response }; sets the sid cookie like a password sign-in. A passkey not
    // registered here: 401 { unknownCredential: true }.
    route('POST', '/api/passkey/options', 'public', async ({ req }) => {
      if (await overLimit(dk.addressRateKey('passkey', clientIp(req)), PER_ADDRESS))
        return [429, { error: 'Too many sign-in attempts. Try again in a few minutes.' }];
      const rp = relyingParty(req);
      return rp
        ? [200, await dk.authenticationOptions(rp)]
        : [400, { error: modules.auth.NO_PASSKEY_SITE }];
    }),
    route('POST', '/api/passkey/session', 'public', async ({ req, reply, body }) => {
      const rp = relyingParty(req);
      if (!rp) return [400, { error: modules.auth.NO_PASSKEY_SITE }];
      let username: string;
      try {
        username = await dk.signInWithPasskey(store, body.response, rp);
      } catch (err) {
        await auditLogin(req, {
          username: null,
          identifier: 'passkey',
          method: 'passkey',
          outcome: 'failed',
          reason: (err as Error).message,
        });
        logger('session').warn`Passkey sign-in refused: ${(err as Error).message}`;
        if (err instanceof dk.UnknownPasskeyError)
          return [401, { error: err.message, unknownCredential: true }];
        throw err;
      }
      await dk.recordSignIn(store, username);
      const boundPhone = hostGatePhone(req);
      const initialGate =
        boundPhone && (await dk.accessOf(store, boundPhone, username)) ? boundPhone : null;
      const tok = await dk.createSession(store, username, {
        strong: true,
        client: sessionClientFor(req),
        gate: initialGate,
      });
      await auditLogin(req, {
        username,
        identifier: username,
        method: 'passkey',
        outcome: 'success',
      });
      logger('session').info`${username} signed in with a passkey`;
      reply.setCookie('sid', tok, sessionCookieOpts(req));
      return [200, { ok: true, ...sessionTokenFor(req, tok) }];
    }),

    // Step-up (see STEP_UP): POST options (the signed-in user's passkeys for this site; 409 none), then POST
    // { response } with the WebAuthn answer OR { password } for accounts that allow passwords: the session is confirmed
    // for security.stepUpMinutes { strongUntil }.
    route('POST', '/api/me/step-up/options', 'user', async ({ session, req }) => {
      const rp = relyingParty(req);
      return rp
        ? [200, await dk.confirmationOptions(store, session.user, rp)]
        : [400, { error: modules.auth.NO_PASSKEY_SITE }];
    }),
    route('POST', '/api/me/step-up/biometric/options', 'user', async ({ session, body }) => [
      200,
      await dk.issueBiometricChallenge(store, biometricChallenges, session.user, body.keyId),
    ]),
    route('POST', '/api/me/step-up', 'user', async ({ session, req, body }) => {
      if (body.biometricKeyId !== undefined || body.signature !== undefined) {
        await dk.verifyBiometricStepUp(store, biometricChallenges, session.user, {
          keyId: body.biometricKeyId,
          challenge: body.challenge,
          signature: body.signature,
        });
        const at = await dk.markSessionStrong(store, session.tokenHash);
        logger('session').info`${session.user} confirmed with hardware biometric key (step-up)`;
        return [200, { strongUntil: new Date(at + STEP_UP_MS).toISOString() }];
      }
      if (
        body.response === undefined &&
        typeof body.password === 'string' &&
        body.password.length > 0
      ) {
        if ((await dk.listPasskeys(store, session.user)).length > 0) {
          return [403, { error: "Confirm it's you with your passkey to do this." }];
        }
        const userRec = await dk.getUser(store, session.user);
        if (!userRec?.hasPassword)
          return [403, { error: 'This account does not have a password configured.' }];
        const off = await passwordOff(session.user);
        if (off) return [403, { error: off }];
        const refused = await confirmOwnPassword(session.user, body.password);
        if (refused) return refused;
        const at = await markPasswordStepUp(session.tokenHash);
        logger('session').info`${session.user} confirmed with password (step-up)`;
        return [200, { strongUntil: new Date(at + STEP_UP_MS).toISOString() }];
      }
      const rp = relyingParty(req);
      if (!rp) return [400, { error: modules.auth.NO_PASSKEY_SITE }];
      try {
        await dk.confirmWithPasskey(store, session.user, body.response, rp);
      } catch (err) {
        logger('session')
          .warn`${session.user}: passkey confirmation refused: ${(err as Error).message}`;
        throw err;
      }
      const at = await dk.markSessionStrong(store, session.tokenHash);
      logger('session').info`${session.user} confirmed with a passkey`;
      return [200, { strongUntil: new Date(at + STEP_UP_MS).toISOString() }];
    }),
  ];
}

/**
 * Single sign-on: starting a sign-in or a link, and the provider's callback.
 *
 * @param modules - Composed server modules (`context`, `auth`, `mail`, `editing`, `snapshots`, `jobs`).
 * @returns Registered route definitions for this area.
 */
function ssoRoutes(modules: Modules, auditLogin: AuditLogin): Route[] {
  const { STEP_UP_MS, store } = modules.context;
  const {
    clientIp,
    confirmOwnPassword,
    hostGatePhone,
    overLimit,
    PER_ADDRESS,
    providerOf,
    sessionClientFor,
    sessionCookieOpts,
    sessionTokenFor,
    ssoCookieOpts,
    ssoFlows,
    ssoRedirect,
  } = modules.auth;
  const { securityAlert, sendWelcome } = modules.mail;
  function hostProviderRefusal(req: FastifyRequest, provider: dk.SsoProvider): Reply | null {
    const bound = hostGatePhone(req);
    if (bound && dk.phoneDigits(provider.scopePhone) !== dk.phoneDigits(bound)) {
      return [403, { error: 'This sign-in provider is not available on this domain' }];
    }
    return null;
  }
  async function initialGateFor(req: FastifyRequest, username: string): Promise<string | null> {
    const bound = hostGatePhone(req);
    if (!bound) return null;
    return (await dk.accessOf(store, bound, username)) ? bound : null;
  }
  return [
    // Single sign-on (src/sso.ts). Start { provider, invite? } -> { url }: the provider's address to open; the response
    // sets the cookie tying the attempt to this browser. With an invitation link's token, the invitation is accepted
    // with the provider. Linking to the signed-in account: { provider, password } (the current password; not asked when the
    // account has none). The provider sends the browser back to the callback, which signs in (or links) and goes to the
    // page: / signed in, /#sso=linked, or /#sso-error=<message>.
    route('POST', '/api/sso/start', 'public', async ({ req, reply, body }) => {
      if (await overLimit(dk.addressRateKey('sso', clientIp(req)), PER_ADDRESS))
        return [429, { error: 'Too many sign-in attempts. Try again in a few minutes.' }];
      const provider = providerOf(body.provider);
      if (!provider) return [404, { error: 'Unknown sign-in provider' }];
      const hostRefused = hostProviderRefusal(req, provider);
      if (hostRefused) return hostRefused;
      const redirectUri = ssoRedirect(req, provider);
      if (!redirectUri) return [400, { error: modules.auth.NO_SSO_SITE }];
      const invite = dk.bodyText(body.invite, 'invite') || undefined;
      const native = body.native === true;
      if (native) {
        const { ticket, nativeVerifier } = dk.createNativeSsoInitTicket(ssoFlows, {
          providerId: provider.id,
          mode: invite ? 'invite' : 'signin',
          redirectUri,
          inviteToken: invite,
        });
        const origin = new URL(redirectUri).origin;
        return [
          200,
          { url: `${origin}/api/sso/begin?t=${encodeURIComponent(ticket)}`, nativeVerifier },
        ];
      }
      const { url, binding } = await dk.startSso(ssoFlows, provider, {
        mode: invite ? 'invite' : 'signin',
        redirectUri,
        inviteToken: invite,
        native: false,
      });
      reply.setCookie('dk_sso', binding, ssoCookieOpts(req, 600));
      return [200, { url }];
    }),
    route('GET', '/api/sso/begin', 'public', async ({ req, reply }) => {
      reply.header('Cache-Control', 'no-store');
      reply.header('Referrer-Policy', 'no-referrer');
      const ticketId = dk.bodyText((req.query as Record<string, unknown>)?.t, 't');
      const ticket = dk.consumeNativeSsoInitTicket(ssoFlows, ticketId);
      if (!ticket) {
        return reply.redirect(
          `doorking://sso/callback?error=${encodeURIComponent('Sign-in link expired. Please try again.')}`,
          302,
        );
      }
      const provider = providerOf(ticket.providerId);
      if (!provider) {
        return reply.redirect(
          `doorking://sso/callback?error=${encodeURIComponent('Unknown sign-in provider')}`,
          302,
        );
      }
      try {
        const { url, binding } = await dk.startSso(ssoFlows, provider, {
          mode: ticket.mode,
          redirectUri: ticket.redirectUri,
          username: ticket.username,
          inviteToken: ticket.inviteToken,
          native: true,
          nativeVerifierHash: ticket.nativeVerifierHash,
        });
        reply.setCookie('dk_sso', binding, ssoCookieOpts(req, 600));
        return reply.redirect(url, 302);
      } catch (err) {
        logger('session')
          .warn`Native SSO begin failed for ${provider.id}: ${(err as Error).message}`;
        return reply.redirect(
          `doorking://sso/callback?error=${encodeURIComponent('Could not start sign-in. Please try again.')}`,
          302,
        );
      }
    }),
    route('POST', '/api/sso/native-exchange', 'public', async ({ req, reply, body }) => {
      const { username, strong } = dk.consumeNativeSsoCode(ssoFlows, body.code, body.verifier);
      const tok = await dk.createSession(store, username, {
        strong,
        client: sessionClientFor(req),
        gate: await initialGateFor(req, username),
      });
      reply.setCookie('sid', tok, sessionCookieOpts(req));
      return [200, { ok: true, ...sessionTokenFor(req, tok) }];
    }),
    route('POST', '/api/sso/google-nonce', 'public', async ({ req, body }) => {
      if (await overLimit(dk.addressRateKey('sso', clientIp(req)), PER_ADDRESS))
        return [429, { error: 'Too many sign-in attempts. Try again in a few minutes.' }];
      const provider = providerOf(body.provider);
      if (!provider) return [404, { error: 'Unknown sign-in provider' }];
      const hostRefused = hostProviderRefusal(req, provider);
      if (hostRefused) return hostRefused;
      if (!dk.isNativeGoogleAllowed(provider))
        return [400, { error: `${provider.name} does not allow native Google ID token sign-in` }];
      const nonce = ssoFlows.issueGoogleNonce(provider.id);
      return [
        200,
        {
          nonce,
          clientId: provider.clientId,
          ...(provider.allowedDomains.length === 1
            ? { hostedDomain: provider.allowedDomains[0] }
            : {}),
        },
      ];
    }),
    route('POST', '/api/sso/google-id-token', 'public', async ({ req, reply, body }) => {
      if (await overLimit(dk.addressRateKey('sso', clientIp(req)), PER_ADDRESS))
        return [429, { error: 'Too many sign-in attempts. Try again in a few minutes.' }];
      const provider = providerOf(body.provider);
      if (!provider) return [404, { error: 'Unknown sign-in provider' }];
      const hostRefused = hostProviderRefusal(req, provider);
      if (hostRefused) return hostRefused;
      if (!dk.isNativeGoogleAllowed(provider))
        return [400, { error: `${provider.name} does not allow native Google ID token sign-in` }];
      const idToken = typeof body.idToken === 'string' ? body.idToken.trim() : '';
      const nonce = typeof body.nonce === 'string' ? body.nonce.trim() : '';
      if (!idToken || !nonce) return [400, { error: 'idToken and nonce are required' }];
      try {
        const result = await dk.verifyGoogleIdToken(
          ssoFlows,
          provider,
          idToken,
          nonce,
          Date.now(),
          STEP_UP_MS,
        );
        const done = await dk.completeSso(store, provider, result);
        logger('session')
          .info`${done.username}: ${provider.name} Google ID token sign-in (${done.outcome})`;
        if (done.outcome === 'linked')
          await securityAlert(
            done.username,
            `Sign-in with ${provider.name} was linked to your account`,
          );
        if (done.outcome === 'invite-accepted')
          await sendWelcome(done.username, { phone: done.invitePhone, isResident: false });
        await auditLogin(req, {
          username: done.username,
          identifier: result.identity.email || done.username,
          role: 'staff',
          method: `sso:${provider.id}`,
          outcome: 'success',
          gatePhone: provider.scopePhone,
        });
        const tok = await dk.createSession(store, done.username, {
          strong: result.strong,
          client: sessionClientFor(req),
          gate: await initialGateFor(req, done.username),
        });
        reply.setCookie('sid', tok, sessionCookieOpts(req));
        return [200, { ok: true, ...sessionTokenFor(req, tok) }];
      } catch (caught) {
        const err = caught as Error & { status?: number };
        await auditLogin(req, {
          username: null,
          identifier: provider.id,
          method: `sso:${provider.id}`,
          outcome: 'failed',
          reason: err.message,
          gatePhone: provider.scopePhone,
        });
        logger('session')
          .warn`Google ID token sign-in with ${provider.name} refused: ${err.message}`;
        throw err;
      }
    }),
    route('POST', '/api/me/sso/start', 'user', async ({ session, req, reply, body }) => {
      if (await dk.isResidentOnlyUser(store, session.user)) {
        return [403, { error: 'Single sign-on is not available for Resident Portal accounts.' }];
      }
      const provider = providerOf(body.provider);
      if (!provider) return [404, { error: 'Unknown sign-in provider' }];
      const hostRefused = hostProviderRefusal(req, provider);
      if (hostRefused) return hostRefused;
      const roleOnGate = await dk.accessOf(store, provider.scopePhone, session.user);
      if (!roleOnGate || roleOnGate === 'resident') {
        return [
          403,
          { error: 'You must be a staff member or admin of this gate to link its SSO provider.' },
        ];
      }
      const redirectUri = ssoRedirect(req, provider);
      if (!redirectUri) return [400, { error: modules.auth.NO_SSO_SITE }];
      const refused = await confirmOwnPassword(session.user, body.password);
      if (refused) return refused;
      const { url, binding } = await dk.startSso(ssoFlows, provider, {
        mode: 'link',
        redirectUri,
        username: session.user,
      });
      reply.setCookie('dk_sso', binding, ssoCookieOpts(req, 600));
      return [200, { url }];
    }),
    route('GET', '/api/sso/:provider/callback', 'public', async ({ req, reply, params }) => {
      const query = new URL(req.url, 'http://local').searchParams;
      reply.clearCookie('dk_sso', ssoCookieOpts(req));
      const provider = providerOf(params.provider);
      const isNativeFlow = ssoFlows.isNativeState(query.get('state'));
      try {
        if (!provider) throw dk.httpError('Unknown sign-in provider', 404);
        const result = await dk.finishSso(
          ssoFlows,
          provider,
          query,
          req.cookies?.dk_sso || '',
          Date.now(),
          STEP_UP_MS,
        );
        const done = await dk.completeSso(store, provider, result);
        logger('session').info`${done.username}: ${provider.name} single sign-on (${done.outcome})`;
        if (done.outcome === 'linked')
          await securityAlert(
            done.username,
            `Sign-in with ${provider.name} was linked to your account`,
          );
        if (done.outcome === 'invite-accepted')
          await sendWelcome(done.username, { phone: done.invitePhone, isResident: false });
        if (result.mode === 'link') return reply.redirect('/#sso=linked', 302);
        await auditLogin(req, {
          username: done.username,
          identifier: result.identity.email || done.username,
          role: 'staff',
          method: `sso:${provider.id}`,
          outcome: 'success',
          gatePhone: provider.scopePhone,
        });
        if (result.native && result.nativeVerifierHash) {
          const code = dk.issueNativeSsoCode(ssoFlows, {
            username: done.username,
            strong: result.strong,
            verifierHash: result.nativeVerifierHash,
          });
          return reply.redirect(`doorking://sso/callback?code=${encodeURIComponent(code)}`, 302);
        }
        reply.setCookie(
          'sid',
          await dk.createSession(store, done.username, {
            strong: result.strong,
            client: sessionClientFor(req),
            gate: await initialGateFor(req, done.username),
          }),
          sessionCookieOpts(req),
        );
        const returnTo = readAllowedReturnTo(req);
        if (returnTo) {
          reply.clearCookie('dk_return_to', { path: '/' });
          // Break the cross-site redirect chain from the IdP with a same-origin HTML hop so
          // browsers send the SameSite=Strict session cookie on the consent GET.
          return reply
            .code(200)
            .type('text/html; charset=utf-8')
            .header('Cache-Control', 'no-store')
            .send(
              `<!doctype html><meta http-equiv="refresh" content="0;url=${returnTo}"><script>location.replace(${JSON.stringify(returnTo)});</script>`,
            );
        }
        return reply.redirect('/', 302);
      } catch (caught) {
        const err = caught as Error & { status?: number };
        await auditLogin(req, {
          username: null,
          identifier: provider?.id || 'sso',
          method: `sso:${provider?.id || 'unknown'}`,
          outcome: 'failed',
          reason: err.message,
          gatePhone: provider?.scopePhone ?? null,
        });
        logger('session')
          .warn`Single sign-on${provider ? ` with ${provider.name}` : ''} refused: ${err.message}`;
        const msg = err.status
          ? err.message
          : `The ${provider ? provider.name : ''} sign-in couldn't be checked. Try again.`;
        if (isNativeFlow)
          return reply.redirect(`doorking://sso/callback?error=${encodeURIComponent(msg)}`, 302);
        return reply.redirect(`/#sso-error=${encodeURIComponent(msg)}`, 302);
      }
    }),
  ];
}

/**
 * Consumer social login routes for Resident Portal access (Google, Microsoft, Apple, Facebook, LinkedIn).
 * All sessions created here are strictly `auth_class = 'social_resident'` (`strong = false`).
 */
function socialRoutes(modules: Modules, auditLogin: AuditLogin): Route[] {
  const { eligibleSocialResidentGates, SOCIAL_GATE_DISABLED, SOCIAL_STAFF_FORBIDDEN, store } =
    modules.context;
  const {
    clientIp,
    hostGatePhone,
    originForAllowedHost,
    overLimit,
    PER_ADDRESS,
    sessionClientFor,
    sessionCookieOpts,
    socialCookieOpts,
    socialFlows,
    socialHubOrigin,
    socialProviderOf,
    socialProviders,
  } = modules.auth;
  const { securityAlert, sendWelcome } = modules.mail;

  async function handleSocialCallback(
    req: FastifyRequest,
    reply: FastifyReply,
    params: Record<string, string>,
    body: Body,
    isPost: boolean,
  ): Promise<Reply | FastifyReply> {
    reply.header('Cache-Control', 'no-store');
    reply.header('Referrer-Policy', 'no-referrer');
    const provider = socialProviderOf(params.id);
    if (isPost && provider && provider.kind !== 'apple') {
      return [405, { error: 'POST callback is only supported for Sign in with Apple.' }];
    }
    const query = (req.query || {}) as Record<string, unknown>;
    const rawState = dk.bodyText(isPost ? body.state : query.state, 'state');
    if (rawState) {
      const cachedNative = socialFlows.getNativeCallback(rawState);
      if (cachedNative) return reply.redirect(cachedNative, 303);
    }
    const peeked = rawState ? socialFlows.peekFlow(rawState) : null;
    const isNative = Boolean(peeked?.native);
    const returnOrigin = peeked ? originForAllowedHost(peeked.returnHost) : null;
    if (provider) {
      reply.clearCookie(
        'dk_social_flow',
        socialCookieOpts(req, { sameSite: provider.kind === 'apple' ? 'none' : 'lax' }),
      );
    }
    try {
      if (!provider) throw dk.httpError('That social sign-in provider is not available.', 404);
      const flowCookie = String(req.cookies?.dk_social_flow || '');
      const result = await dk.finishSocialFlow(socialFlows, provider, {
        code: dk.bodyText(isPost ? body.code : query.code, 'code') || undefined,
        state: rawState || undefined,
        error: dk.bodyText(isPost ? body.error : query.error, 'error') || undefined,
        errorDescription:
          dk.bodyText(
            isPost ? body.error_description : query.error_description,
            'error_description',
          ) || undefined,
        appleUserJson: isPost ? dk.bodyText(body.user, 'user') || undefined : undefined,
        cookieBinding: flowCookie,
      });
      const targetOrigin = originForAllowedHost(result.returnHost);
      if (!result.native && !targetOrigin) throw dk.httpError(modules.auth.NO_SOCIAL_SITE, 400);

      if (
        result.mode === 'link' &&
        result.linkAuthClass === 'social_resident' &&
        result.linkUsername
      ) {
        if (!(await dk.isResidentOnlyUser(store, result.linkUsername))) {
          throw dk.httpError(SOCIAL_STAFF_FORBIDDEN, 403);
        }
      }

      const done = await dk.completeSocialAuth(store, provider, {
        mode: result.mode,
        identity: result.identity,
        inviteToken: result.inviteToken,
        linkUsername: result.linkUsername,
        hostGatePhone: result.hostGatePhone,
      });

      if (done.outcome === 'linked' && result.mode === 'link') {
        await securityAlert(
          done.username,
          `Social sign-in with ${provider.name} was linked to your account`,
        );
        logger('session').info`${done.username} linked social sign-in (${provider.name})`;
        if (result.native) {
          const deepLink = `doorking://social/callback?linked=${encodeURIComponent(provider.id)}`;
          socialFlows.rememberNativeCallback(rawState, deepLink);
          return reply.redirect(deepLink, 303);
        }
        const finishCode = socialFlows.issueFinishCode({
          returnHost: result.returnHost,
          initBindingHash: result.initBindingHash,
          mode: 'link',
          username: done.username,
          providerId: provider.id,
          hostGatePhone: result.hostGatePhone,
        });
        return reply.redirect(
          `${targetOrigin}/api/social/finish?c=${encodeURIComponent(finishCode)}`,
          303,
        );
      }

      if (done.outcome === 'invite-accepted') {
        await sendWelcome(done.username, { phone: done.gatePhone || '', isResident: true });
      } else if (done.outcome === 'linked') {
        await securityAlert(
          done.username,
          `Social sign-in with ${provider.name} was linked to your account`,
        );
      }

      await auditLogin(req, {
        username: done.username,
        identifier: result.identity.email || done.username,
        role: 'resident',
        method: `social:${provider.id}`,
        outcome: 'success',
      });
      logger('session')
        .info`${done.username} signed in via social login (${provider.name}, ${done.outcome})`;

      if (result.native && result.nativeChallenge) {
        const nativeCode = socialFlows.issueNativeCode({
          username: done.username,
          providerId: provider.id,
          hostGatePhone: result.hostGatePhone || done.gatePhone || null,
          nativeChallenge: result.nativeChallenge,
        });
        const deepLink = `doorking://social/callback?code=${encodeURIComponent(nativeCode)}`;
        socialFlows.rememberNativeCallback(rawState, deepLink);
        return reply.redirect(deepLink, 303);
      }
      const finishCode = socialFlows.issueFinishCode({
        returnHost: result.returnHost,
        initBindingHash: result.initBindingHash,
        mode: result.mode,
        username: done.username,
        providerId: provider.id,
        hostGatePhone: result.hostGatePhone || done.gatePhone || null,
      });
      return reply.redirect(
        `${targetOrigin}/api/social/finish?c=${encodeURIComponent(finishCode)}`,
        303,
      );
    } catch (caught) {
      const err = caught as Error & { status?: number };
      await auditLogin(req, {
        username: null,
        identifier: provider?.id || 'social',
        role: 'resident',
        method: `social:${provider?.id || 'unknown'}`,
        outcome: 'failed',
        reason: err.message,
      });
      logger('session')
        .warn`Social sign-in${provider ? ` with ${provider.name}` : ''} refused: ${err.message}`;
      const msg = err.status
        ? err.message
        : `The ${provider ? provider.name : 'social'} sign-in could not be verified. Try again.`;
      if (isNative) {
        const deepLink = `doorking://social/callback?error=${encodeURIComponent(msg)}`;
        if (rawState) socialFlows.rememberNativeCallback(rawState, deepLink);
        return reply.redirect(deepLink, 303);
      }
      if (peeked && returnOrigin) {
        const finishCode = socialFlows.issueFinishCode({
          returnHost: peeked.returnHost,
          initBindingHash: peeked.initBindingHash,
          mode: peeked.mode,
          providerId: peeked.providerId,
          hostGatePhone: peeked.hostGatePhone,
          error: msg,
        });
        return reply.redirect(
          `${returnOrigin}/api/social/finish?c=${encodeURIComponent(finishCode)}`,
          303,
        );
      }
      return reply.redirect(`/#social-error=${encodeURIComponent(msg)}`, 303);
    }
  }

  return [
    // Starts a consumer social login or resident invite acceptance flow.
    route('POST', '/api/social/start', 'public', async ({ req, reply, body }) => {
      if (await overLimit(dk.addressRateKey('sso', clientIp(req)), PER_ADDRESS)) {
        return [429, { error: 'Too many sign-in attempts. Try again in a few minutes.' }];
      }
      const provider = socialProviderOf(body.provider);
      if (!provider) return [404, { error: 'That social sign-in provider is not available.' }];
      const hubOrigin = socialHubOrigin(req);
      const returnHost = requestHost(req);
      if (!hubOrigin || !originForAllowedHost(returnHost))
        return [400, { error: modules.auth.NO_SOCIAL_SITE }];

      const isNative = body.native === true;
      const invite =
        typeof body.invite === 'string' && body.invite.trim() ? body.invite.trim() : undefined;
      const bound = hostGatePhone(req);
      let slugPhone: string | null = null;
      if (!bound && !invite && typeof body.gateSlug === 'string') {
        const slug = body.gateSlug.trim().toLowerCase();
        if (dk.SLUG_RE.test(slug)) slugPhone = await dk.getGatePhoneBySlug(store, slug);
      }
      const targetGatePhone = bound || (invite ? null : slugPhone) || null;
      if (targetGatePhone && !(await dk.isGateSocialLoginEnabled(store, targetGatePhone))) {
        return [403, { error: SOCIAL_GATE_DISABLED }];
      }
      if (invite) {
        const tok = await dk.peekToken(store, 'invite', invite);
        if (!tok)
          return [
            400,
            {
              error:
                'This invitation link is invalid, used or expired. Ask the gate admin to send a new one.',
            },
          ];
        const parsed = dk.parseInviteData(tok.data);
        if (!parsed)
          return [
            400,
            {
              error:
                'This invitation link is invalid, used or expired. Ask the gate admin to send a new one.',
            },
          ];
        if (parsed.kind !== 'resident' || !(await dk.isResidentOnlyUser(store, tok.username))) {
          return [
            403,
            { error: 'Social sign-in can only be used with Resident Portal invitations.' },
          ];
        }
        const invitePhone = dk.phoneDigits(parsed.phone);
        if (bound && invitePhone && bound !== invitePhone) {
          return [403, { error: 'This invitation belongs to a different gate.' }];
        }
        if (invitePhone && !(await dk.isGateSocialLoginEnabled(store, invitePhone))) {
          return [403, { error: SOCIAL_GATE_DISABLED }];
        }
      }

      let initBindingHash: Buffer = Buffer.alloc(0);
      let nativeVerifier: string | undefined;
      let nativeChallenge: Buffer | undefined;
      if (isNative) {
        nativeVerifier = dk.randomSocialToken();
        nativeChallenge = dk.hashSocialBinding(nativeVerifier);
      } else {
        const initBinding = dk.randomSocialToken();
        initBindingHash = dk.hashSocialBinding(initBinding);
        reply.setCookie(
          'dk_social_init',
          initBinding,
          socialCookieOpts(req, { maxAge: 600, sameSite: 'lax' }),
        );
      }
      const ticket = socialFlows.issueInitTicket({
        initBindingHash,
        returnHost,
        hostGatePhone: targetGatePhone,
        providerId: provider.id,
        mode: invite ? 'invite' : 'signin',
        inviteToken: invite,
        native: isNative,
        nativeChallenge,
      });
      return [
        200,
        {
          url: `${hubOrigin}/api/social/begin?t=${encodeURIComponent(ticket)}`,
          ...(nativeVerifier ? { nativeVerifier } : {}),
        },
      ];
    }),

    // Hub hop: consumes single-use init ticket, sets hub-scoped dk_social_flow cookie, redirects to IdP.
    route('GET', '/api/social/begin', 'public', async ({ req, reply }) => {
      reply.header('Cache-Control', 'no-store');
      reply.header('Referrer-Policy', 'no-referrer');
      const ticketId = dk.bodyText((req.query as Record<string, unknown>)?.t, 't');
      const ticket = socialFlows.takeInitTicket(ticketId);
      if (!ticket) {
        return reply.redirect(
          `/#social-error=${encodeURIComponent('Sign-in link expired. Please try again.')}`,
          303,
        );
      }
      const provider = socialProviderOf(ticket.providerId);
      const hubOrigin = socialHubOrigin(req);
      if (!provider || !hubOrigin) {
        const msg = 'Social sign-in is not available right now.';
        if (ticket.native) {
          return reply.redirect(`doorking://social/callback?error=${encodeURIComponent(msg)}`, 303);
        }
        return reply.redirect(`/#social-error=${encodeURIComponent(msg)}`, 303);
      }
      try {
        const redirectUri = `${hubOrigin}/api/social/${encodeURIComponent(provider.id)}/callback`;
        const started = await dk.startSocialFlow(socialFlows, provider, {
          mode: ticket.mode,
          redirectUri,
          returnHost: ticket.returnHost,
          hostGatePhone: ticket.hostGatePhone,
          initBindingHash: ticket.initBindingHash,
          inviteToken: ticket.inviteToken,
          linkUsername: ticket.linkUsername,
          linkAuthClass: ticket.linkAuthClass,
          native: ticket.native,
          nativeChallenge: ticket.nativeChallenge,
        });
        reply.setCookie(
          'dk_social_flow',
          started.cookieBinding,
          socialCookieOpts(req, {
            maxAge: 600,
            sameSite: provider.kind === 'apple' ? 'none' : 'lax',
          }),
        );
        return reply.redirect(started.url, 302);
      } catch (err) {
        logger('session')
          .warn`Social sign-in begin failed for ${provider.id}: ${(err as Error).message}`;
        const msg = 'Could not start social sign-in. Please try again.';
        if (ticket.native) {
          return reply.redirect(`doorking://social/callback?error=${encodeURIComponent(msg)}`, 303);
        }
        return reply.redirect(
          `${originForAllowedHost(ticket.returnHost) || ''}/#social-error=${encodeURIComponent(msg)}`,
          303,
        );
      }
    }),

    // Hub callback (GET for Google/Microsoft/Facebook/LinkedIn; POST form_post for Apple).
    route('GET', '/api/social/:id/callback', 'public', async ({ req, reply, params, body }) =>
      handleSocialCallback(req, reply, params, body, false),
    ),
    route('POST', '/api/social/:id/callback', 'public', async ({ req, reply, params, body }) =>
      handleSocialCallback(req, reply, params, body, true),
    ),

    // Return-host finish hop: verifies host + dk_social_init cookie hash, sets SameSite=Strict sid, emits trampoline.
    route('GET', '/api/social/finish', 'public', async ({ req, reply }) => {
      reply.header('Cache-Control', 'no-store');
      reply.header('Referrer-Policy', 'no-referrer');
      const code = dk.bodyText((req.query as Record<string, unknown>)?.c, 'c');
      const initCookie = String(req.cookies?.dk_social_init || '');
      reply.clearCookie('dk_social_init', socialCookieOpts(req, { sameSite: 'lax' }));
      const entry = socialFlows.takeFinishCode(code);
      if (
        !entry ||
        entry.returnHost !== requestHost(req) ||
        !dk.verifySocialBinding(initCookie, entry.initBindingHash)
      ) {
        return reply.redirect(
          `/#social-error=${encodeURIComponent('Social sign-in could not be verified. Please try again.')}`,
          303,
        );
      }
      if (entry.error) {
        const frag = entry.mode === 'link' ? 'social-link-error' : 'social-error';
        return reply.redirect(`/#${frag}=${encodeURIComponent(entry.error)}`, 303);
      }
      if (entry.mode === 'link') {
        return reply.redirect(`/#social-linked=${encodeURIComponent(entry.providerId)}`, 303);
      }
      if (!entry.username) {
        return reply.redirect(
          `/#social-error=${encodeURIComponent('Social sign-in failed.')}`,
          303,
        );
      }
      const eligible = await eligibleSocialResidentGates(entry.username);
      if (
        !eligible.length ||
        (entry.hostGatePhone && !eligible.some((g) => g.phoneNumber === entry.hostGatePhone))
      ) {
        return reply.redirect(`/#social-error=${encodeURIComponent(SOCIAL_GATE_DISABLED)}`, 303);
      }
      const initialGate =
        entry.hostGatePhone && eligible.some((g) => g.phoneNumber === entry.hostGatePhone)
          ? entry.hostGatePhone
          : eligible.length === 1
            ? (eligible[0]?.phoneNumber ?? null)
            : null;
      const tok = await dk.createSession(store, entry.username, {
        strong: false,
        client: sessionClientFor(req),
        gate: initialGate,
        authClass: 'social_resident',
      });
      reply.setCookie('sid', tok, sessionCookieOpts(req));
      const returnTo = readAllowedReturnTo(req);
      let target = '/';
      if (returnTo) {
        reply.clearCookie('dk_return_to', { path: '/' });
        target = returnTo;
      }
      return reply
        .code(200)
        .type('text/html; charset=utf-8')
        .header('Cache-Control', 'no-store')
        .send(
          `<!doctype html><meta http-equiv="refresh" content="0;url=${target}"><script>location.replace(${JSON.stringify(target)});</script>`,
        );
    }),

    // Native mobile/desktop exchange of single-use PKCE-bound code for a social_resident bearer token.
    route('POST', '/api/social/native-exchange', 'public', async ({ req, body }) => {
      if (await overLimit(dk.addressRateKey('sso', clientIp(req)), PER_ADDRESS)) {
        return [429, { error: 'Too many sign-in attempts. Try again in a few minutes.' }];
      }
      const entry = socialFlows.consumeNativeCode(body.code, body.verifier);
      const eligible = await eligibleSocialResidentGates(entry.username);
      if (
        !eligible.length ||
        (entry.hostGatePhone && !eligible.some((g) => g.phoneNumber === entry.hostGatePhone))
      ) {
        return [403, { error: SOCIAL_GATE_DISABLED }];
      }
      const initialGate =
        entry.hostGatePhone && eligible.some((g) => g.phoneNumber === entry.hostGatePhone)
          ? entry.hostGatePhone
          : eligible.length === 1
            ? (eligible[0]?.phoneNumber ?? null)
            : null;
      const tok = await dk.createSession(store, entry.username, {
        strong: false,
        client: 'native',
        gate: initialGate,
        authClass: 'social_resident',
      });
      return [200, { ok: true, sessionToken: `dks_${tok}`, authClass: 'social_resident' as const }];
    }),

    // Native Android Google Sign-In nonce issuer.
    route('POST', '/api/social/google-nonce', 'public', async ({ req, body }) => {
      if (await overLimit(dk.addressRateKey('sso', clientIp(req)), PER_ADDRESS)) {
        return [429, { error: 'Too many sign-in attempts. Try again in a few minutes.' }];
      }
      const requestedId =
        typeof body.provider === 'string' && body.provider.trim()
          ? body.provider.trim()
          : undefined;
      const provider = requestedId
        ? socialProviderOf(requestedId)
        : socialProviders().find((p) => p.kind === 'google' && p.nativeGoogle);
      if (!provider || provider.kind !== 'google' || !provider.nativeGoogle) {
        return [404, { error: 'Native Google sign-in is not enabled on this server.' }];
      }
      return [
        200,
        {
          nonce: socialFlows.issueGoogleNonce(provider.id),
          provider: provider.id,
          clientId: provider.clientId,
        },
      ];
    }),

    // Native Android Google Sign-In ID token verification (supports signin & optional resident invite acceptance).
    route('POST', '/api/social/google-id-token', 'public', async ({ req, body }) => {
      if (await overLimit(dk.addressRateKey('sso', clientIp(req)), PER_ADDRESS)) {
        return [429, { error: 'Too many sign-in attempts. Try again in a few minutes.' }];
      }
      const requestedId =
        typeof body.provider === 'string' && body.provider.trim()
          ? body.provider.trim()
          : undefined;
      const provider = requestedId
        ? socialProviderOf(requestedId)
        : socialProviders().find((p) => p.kind === 'google' && p.nativeGoogle);
      if (!provider || provider.kind !== 'google' || !provider.nativeGoogle) {
        return [404, { error: 'Native Google sign-in is not enabled on this server.' }];
      }
      const idToken = dk.bodyText(body.idToken, 'idToken').trim();
      const nonce = dk.bodyText(body.nonce, 'nonce').trim();
      if (!idToken || !nonce) return [400, { error: 'idToken and nonce are required.' }];
      const bound = hostGatePhone(req);
      if (bound && !(await dk.isGateSocialLoginEnabled(store, bound))) {
        return [403, { error: SOCIAL_GATE_DISABLED }];
      }
      let identity: dk.SocialClaims;
      try {
        identity = await dk.verifySocialGoogleIdToken(socialFlows, provider, idToken, nonce);
      } catch (err) {
        const e = err as Error & { status?: number };
        await auditLogin(req, {
          username: null,
          identifier: provider.id,
          role: 'resident',
          method: `social:${provider.id}`,
          outcome: 'failed',
          reason: e.message,
        });
        return [e.status || 401, { error: e.message }];
      }

      const invite =
        typeof body.invite === 'string' && body.invite.trim() ? body.invite.trim() : undefined;
      let done: Awaited<ReturnType<typeof dk.completeSocialAuth>>;
      try {
        done = await dk.completeSocialAuth(store, provider, {
          mode: invite ? 'invite' : 'signin',
          identity,
          inviteToken: invite,
          hostGatePhone: bound,
        });
      } catch (err) {
        const e = err as Error & { status?: number };
        await auditLogin(req, {
          username: null,
          identifier: identity.email || provider.id,
          role: 'resident',
          method: `social:${provider.id}`,
          outcome: 'failed',
          reason: e.message,
        });
        return [e.status || 403, { error: e.message }];
      }
      if (done.outcome === 'invite-accepted') {
        await sendWelcome(done.username, { phone: done.gatePhone || '', isResident: true });
      } else if (done.outcome === 'linked') {
        await securityAlert(
          done.username,
          `Social sign-in with ${provider.name} was linked to your account`,
        );
      }
      await auditLogin(req, {
        username: done.username,
        identifier: identity.email || done.username,
        role: 'resident',
        method: `social:${provider.id}`,
        outcome: 'success',
      });
      const eligible = await eligibleSocialResidentGates(done.username);
      const initialGate =
        bound && eligible.some((g) => g.phoneNumber === bound)
          ? bound
          : done.gatePhone || (eligible.length === 1 ? (eligible[0]?.phoneNumber ?? null) : null);
      const tok = await dk.createSession(store, done.username, {
        strong: false,
        client: 'native',
        gate: initialGate,
        authClass: 'social_resident',
      });
      return [200, { ok: true, sessionToken: `dks_${tok}`, authClass: 'social_resident' as const }];
    }),
  ];
}
